"""How the harness reads `docker compose ps`, without docker."""

import json

import pytest

from harness.stack import service_exit_code

pytestmark = pytest.mark.unit


def container(state: str, exit_code: int, one_off: bool = False) -> dict:
    labels = f"com.docker.compose.oneoff={one_off},com.docker.compose.service=relayer"
    return {"State": state, "ExitCode": exit_code, "Labels": labels}


def lines(*containers: dict) -> str:
    return "\n".join(json.dumps(c) for c in containers) + "\n"


def test_reads_the_service_container_in_either_format():
    assert service_exit_code(lines(container("exited", 1))) == 1
    assert service_exit_code(lines(container("running", 0))) is None
    assert service_exit_code(json.dumps([container("exited", 3)])) == 3


def test_leaves_out_containers_of_compose_run():
    listed = lines(container("running", 0, one_off=True), container("exited", 1))
    assert service_exit_code(listed) == 1


def test_names_what_compose_listed_when_it_is_not_one_container():
    with pytest.raises(RuntimeError, match="lists 0 containers"):
        service_exit_code("")
    with pytest.raises(RuntimeError, match="lists 0 containers"):
        service_exit_code(lines(container("running", 0, one_off=True)))
    with pytest.raises(RuntimeError, match="lists 2 containers"):
        service_exit_code(lines(container("exited", 1), container("running", 0)))
