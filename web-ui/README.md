# Bridge Web UI

An internal web UI for the Polygon ↔ Nimiq bridge. It exposes the `status`, `mint` and
`burn` flows of [`python-bridge-tool`](../python-bridge-tool) and streams the steps of a
cross-chain transfer live, so a burn that takes ~25 minutes shows what it is waiting on.

Transaction building, signing and serialization all stay in `bridge_tool` — this package
is a thin `aiohttp` server over `BridgeOrchestrator`. Nothing is re-implemented in
JavaScript, and the browser never handles a private key.

## Install

```bash
./install.sh
```

Installs the sibling `python-bridge-tool` and this package, both editable. Python 3.10+.

`aiohttp` is already a dependency of the bridge tool, so the server adds no new
third-party packages.

## Run

```bash
bridge-web --config ../python-bridge-tool/config.toml
```

Then open <http://127.0.0.1:8080>.

`--config` is optional — without it the server still starts, and the endpoints and keys
can be supplied from the UI's settings panel.

| Flag | Default | Notes |
|---|---|---|
| `--config PATH` | *(none)* | A bridge-tool `config.toml` |
| `--host HOST` | `127.0.0.1` | Only widen on a trusted network — see below |
| `--port PORT` | `8080` | |
| `--log-level LEVEL` | `INFO` | `DEBUG`, `INFO`, `WARNING`, `ERROR` |

## Security

The server signs with the private keys from `config.toml`, so **anything that can reach
it can move funds**. It binds `127.0.0.1` by default; keep it there unless you have a
specific reason not to. Private keys are never sent to the browser — the settings view
shows them redacted, and overrides are held in server memory only, never written back to
`config.toml`.

## Test

```bash
pip install -e '.[dev]'
pytest
```

Lint and format, matching the sibling package and CI:

```bash
ruff check .
black --check .
```
