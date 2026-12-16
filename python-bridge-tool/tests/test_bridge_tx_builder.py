"""The release transaction, byte for byte against the A-6 vectors (§ 3.2, § 6.4)."""

import pytest

from bridge_tool.bridge_tx_builder import (
    EMPTY_SIGNATURE_PROOF,
    Release,
    address_of,
    public_key_of,
    release_value,
    serialize_path,
)

from .burn_fixtures import nodes, records, unhex, vectors


def vector_release(**overrides) -> Release:
    release = vectors()["release"]
    fields = {
        "bridge": unhex(vectors()["addresses"]["nimiqBridge"]),
        "target": unhex(release["target"]),
        "record": records()[release["record"]],
        "path": tuple(nodes(release["path"])),
        "oracle_index": release["oracleIndex"],
        "value": release["value"],
        "fee": release["fee"],
        "validity_start_height": release["validityStartHeight"],
        "network_id": release["networkId"],
    }
    return Release(**{**fields, **overrides})


class TestBlake2bPath:
    def test_every_vector_proof_serializes_as_core_rs(self):
        for proof in vectors()["proofs"]:
            assert serialize_path(nodes(proof["path"])) == unhex(proof["merkleProof"])

    def test_an_empty_path_is_the_variant_and_count_only(self):
        assert serialize_path([]) == bytes([3, 0])


class TestRelease:
    def test_the_message_is_the_content_with_an_empty_signature(self):
        assert vector_release().content() == unhex(vectors()["release"]["signedMessage"])
        assert EMPTY_SIGNATURE_PROOF == bytes(98)

    def test_the_target_signs_the_full_transaction(self):
        release = vectors()["release"]
        signed = vector_release().sign(unhex(release["privateKey"]))
        assert signed.transaction == unhex(release["transaction"])
        assert signed.hash == unhex(release["hash"])
        assert unhex(release["senderData"]) in signed.transaction

    def test_the_key_is_the_target_s(self):
        key = unhex(vectors()["release"]["privateKey"])
        assert public_key_of(key) == unhex(vectors()["release"]["publicKey"])
        assert address_of(public_key_of(key)) == unhex(vectors()["release"]["target"])

    def test_no_other_key_signs_a_release(self):
        with pytest.raises(ValueError, match="only the target can sign"):
            vector_release().sign(bytes([7]) * 32)

    def test_signing_is_deterministic_so_a_rebuild_is_identical(self):
        key = unhex(vectors()["release"]["privateKey"])
        assert vector_release().sign(key) == vector_release().sign(key)

    def test_a_zero_value_does_not_build(self):
        with pytest.raises(ValueError):
            vector_release(value=0, fee=2_500_000)


class TestValue:
    def test_value_is_amount_minus_fee(self):
        release = vectors()["release"]
        assert release_value(release["amount"], release["fee"]) == release["value"]

    def test_the_default_fee_releases_everything(self):
        assert release_value(2_500_000, 0) == 2_500_000

    @pytest.mark.parametrize("fee", [2_500_000, 2_500_001])
    def test_a_fee_not_strictly_below_the_amount_is_refused(self, fee):
        with pytest.raises(ValueError, match="strictly below"):
            release_value(2_500_000, fee)

    def test_one_luna_releases_only_without_a_fee(self):
        assert release_value(1, 0) == 1
        with pytest.raises(ValueError):
            release_value(1, 1)

    @pytest.mark.parametrize("fee", [0.5, 1.0, True, "1"])
    def test_a_fee_that_is_not_a_whole_number_of_luna_is_refused(self, fee):
        with pytest.raises(ValueError, match="whole number of luna"):
            release_value(10, fee)

    def test_a_negative_fee_is_refused(self):
        with pytest.raises(ValueError, match="negative"):
            release_value(10, -1)
