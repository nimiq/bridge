"""The relayer's `GET /proof` answers, as A-8 serves them for the A-6 vectors."""

from unittest.mock import AsyncMock, MagicMock

import aiohttp
import pytest

from bridge_tool.bridge_monitor_client import (
    PROOFS_PER_ANSWER,
    BridgeMonitorClient,
    BridgeMonitorError,
    ProofValidationError,
    RecordProof,
    parse_proofs,
)
from bridge_tool.burn_tree import RecordTree, record_leaf
from bridge_tool.config import BridgeConfig
from bridge_tool.retry import TransientError

from .burn_fixtures import forwarded, nodes, records, tx_hash, vectors

RELEASE = vectors()["release"]


def served(**overrides) -> dict:
    """`MerkleProofResponse` for record 0 after update 5, as the relayer serializes it."""
    record = records()[0]
    entry = {
        "record": {
            "tx_hash": tx_hash(0),
            "block_number": 100,
            "log_index": 0,
            "record": record.hex(),
            "leaf": record_leaf(record).hex(),
        },
        "merkle_path": RELEASE["path"],
        "merkle_root": RecordTree(forwarded()).root().hex(),
        "oracle_index": RELEASE["oracleIndex"],
    }
    return {**entry, **overrides}


@pytest.fixture
def mock_config():
    config = MagicMock(spec=BridgeConfig)
    config.bridge_monitor_url = "http://localhost:3000/"
    config.max_retries = 3
    config.initial_retry_delay = 0.01
    config.max_retry_delay = 0.05
    return config


@pytest.fixture
def client(mock_config):
    return BridgeMonitorClient(mock_config)


def respond(client, *responses):
    """Serve `(status, body)` pairs in order, one per GET."""
    replies = []
    for status, body in responses:
        response = AsyncMock()
        response.status = status
        response.json = AsyncMock(return_value=body)
        response.text = AsyncMock(return_value=str(body))
        cm = AsyncMock()
        cm.__aenter__ = AsyncMock(return_value=response)
        cm.__aexit__ = AsyncMock(return_value=False)
        replies.append(cm)
    session = AsyncMock()
    session.closed = False
    session.get = MagicMock(side_effect=replies)
    client.session = session
    return session


class TestParse:
    def test_the_vector_release_proof(self):
        (proof,) = parse_proofs([served()], tx_hash(0))
        assert proof == RecordProof(
            tx_hash=tx_hash(0),
            block_number=100,
            log_index=0,
            record=records()[0],
            path=tuple(nodes(RELEASE["path"])),
            merkle_root=RecordTree(forwarded()).root(),
            oracle_index=RELEASE["oracleIndex"],
        )

    def test_one_entry_per_record(self):
        assert len(parse_proofs([served(), served()], tx_hash(0))) == 2

    def test_a_leaf_that_is_not_its_record_s(self):
        entry = served()
        entry["record"]["leaf"] = "00" * 32
        with pytest.raises(ProofValidationError, match="not its record"):
            parse_proofs([entry], tx_hash(0))

    def test_a_path_without_buffer_levels(self):
        with pytest.raises(ProofValidationError, match="no buffer level"):
            parse_proofs([served(merkle_path=[])], tx_hash(0))

    @pytest.mark.parametrize("body", [[], {}, [{"record": {}}]])
    def test_malformed_answers(self, body):
        with pytest.raises(ProofValidationError):
            parse_proofs(body, tx_hash(0))


class TestGetProofs:
    def test_the_base_url_has_no_trailing_slash(self, client):
        assert client.base_url == "http://localhost:3000"

    async def test_a_404_is_retried_until_published(self, client):
        session = respond(client, (404, None), (200, [served()]))
        (proof,) = await client.get_proofs(tx_hash(0))
        assert proof.oracle_index == RELEASE["oracleIndex"]
        assert session.get.call_args.args[0] == f"http://localhost:3000/proof/{tx_hash(0)}"

    async def test_a_full_answer_is_followed_by_the_next(self, client):
        def at(log_index):
            entry = served()
            entry["record"]["log_index"] = log_index
            return entry

        full = [at(2 * k) for k in range(PROOFS_PER_ANSWER)]
        session = respond(client, (200, full), (200, [at(200)]))
        proofs = await client.get_proofs(tx_hash(0))
        assert [p.log_index for p in proofs] == [2 * k for k in range(PROOFS_PER_ANSWER)] + [200]
        first, second = session.get.call_args_list
        assert first.kwargs["params"] is None
        assert second.kwargs["params"] == {"from_log_index": 2 * PROOFS_PER_ANSWER - 1}

    async def test_an_empty_answer_after_a_full_one_ends_the_transaction(self, client):
        full = [served()] * PROOFS_PER_ANSWER
        session = respond(client, (200, full), (200, []))
        assert len(await client.get_proofs(tx_hash(0))) == PROOFS_PER_ANSWER
        assert session.get.call_count == 2

    async def test_never_published(self, client):
        respond(client, *[(404, None)] * 3)
        with pytest.raises(BridgeMonitorError, match="--self-relay"):
            await client.get_proofs(tx_hash(0))

    async def test_a_malformed_proof_is_not_retried(self, client):
        session = respond(client, (200, [served(merkle_path=[])]), (200, [served()]))
        with pytest.raises(ProofValidationError):
            await client.get_proofs(tx_hash(0))
        assert session.get.call_count == 1

    async def test_network_errors_are_transient(self, client):
        session = AsyncMock()
        session.closed = False
        cm = AsyncMock()
        cm.__aenter__ = AsyncMock(side_effect=aiohttp.ClientError("Network error"))
        cm.__aexit__ = AsyncMock(return_value=False)
        session.get = MagicMock(return_value=cm)
        client.session = session
        with pytest.raises(TransientError):
            await client.get_proofs(tx_hash(0), max_attempts=2, delay=0.01)


class TestSession:
    async def test_a_session_is_created_on_demand_and_closed(self, client):
        async with client as c:
            assert c is client and client.session is not None
        assert client.session.closed
