"""Serve the built page in any of its states, without a chain, a wallet or a relayer.

    python tests/preview/serve.py [--port 8099]

The page is served by the real ``create_app``, so with the real headers and files. ``/?state=W5-again``
adds one script tag, for ``seed.js``, before the page's own, which puts the page into that state. The
page goes on from there to the bridge of the state, ``/polygon/?state=W5-again``, as it does from the
root of a real server.
Only here: nothing of this ships, and it listens on 127.0.0.1 only.
"""

from __future__ import annotations

import argparse
import asyncio
import re
import subprocess
import tempfile
from pathlib import Path

from aiohttp import web
from aiohttp.typedefs import Handler

from bridge_web_app.app import STATIC, create_app
from bridge_web_app.config import load_config
from bridge_web_app.service import BridgeService

HERE = Path(__file__).resolve().parent
HOST = "127.0.0.1"

# Nothing here is reached: the page's requests are answered in the browser, by seed.js.
CONFIG = """
[network]
nimiq_rpc_url = "wss://seed.example.test:8648/ws"
evm_rpc_url = "https://evm.example.test/v2/key"
bridge_monitor_url = "http://monitor.example.test:8080"
network_id = "testnet"

[keys]
nimiq_private_key = "0x{one}"
evm_private_key = "0x{two}"

[contracts]
nimiq_oracle_address = "NQ47 PAXL SU1N R9E5 UKNS X1JQ 4VD2 15HD 89U7"
nimiq_bridge_address = "NQ56 QEK4 75PF DAYC 9G6H RJGQ 4VSQ 6TKF Y69M"
evm_oracle_address = "0x68C2544C2f5a5eb3cC8aC0898e94ED579eC00933"
evm_bridge_address = "0x9414F31e8c9fc7BA4b24851451CE31a28919ce19"
evm_oracle_start_block = 1234
""".format(one="11" * 32, two="22" * 32)

SEED = '<script src="/preview/seed.js"></script>\n'

#: Where the page is: at the root, and at the name of each bridge.
PAGE = re.compile(r"/(?:[a-z-]+/)?")


class DormantService(BridgeService):
    """A service that reads nothing, as nothing answers."""

    async def keep_index(self) -> None:
        await asyncio.Event().wait()


@web.middleware
async def seeded(request: web.Request, handler: Handler) -> web.StreamResponse:
    """The page with the seed in front of its own scripts, if a state is asked for: at the root,
    which goes on to the state's bridge, and at any bridge's name."""
    if not PAGE.fullmatch(request.path) or "state" not in request.query:
        return await handler(request)
    page = (request.app[STATIC] / "index.html").read_text(encoding="utf-8")
    # In the head: before the page's module script, which runs once the document is read.
    return web.Response(text=page.replace("</head>", SEED + "</head>", 1), content_type="text/html")


async def seed_js(request: web.Request) -> web.StreamResponse:
    return web.FileResponse(HERE / "seed.js")


async def states_json(request: web.Request) -> web.Response:
    """Every state, read from states.ts each time, so that an edit is there on reload."""
    done = await asyncio.get_running_loop().run_in_executor(
        None,
        lambda: subprocess.run(
            ["node", str(HERE / "states.ts")], capture_output=True, text=True, check=False
        ),
    )
    if done.returncode:
        return web.Response(status=500, text=done.stderr, content_type="text/plain")
    return web.Response(text=done.stdout, content_type="application/json")


async def any_bridge(request: web.Request) -> web.StreamResponse:
    """The page, at the name of whatever bridge a state is on: seed.js answers for it."""
    return web.FileResponse(request.app[STATIC] / "index.html")


def build_app(directory: Path) -> web.Application:
    config_file = directory / "config.toml"
    config_file.write_text(CONFIG)
    config = load_config(config_file)
    app = create_app([config], services={config.name: DormantService(config)})
    app.middlewares.append(seeded)
    app.router.add_get("/preview/seed.js", seed_js)
    app.router.add_get("/preview/states.json", states_json)
    app.router.add_get("/{bridge:[a-z-]+}/", any_bridge)
    return app


async def serve(port: int) -> None:
    with tempfile.TemporaryDirectory() as directory:
        runner = web.AppRunner(build_app(Path(directory)))
        await runner.setup()
        site = web.TCPSite(runner, HOST, port)
        await site.start()
        # The first line says where, so that check.ts can read it with port 0.
        bound = runner.addresses[0][1]
        print(f"listening on http://{HOST}:{bound}/", flush=True)
        try:
            await asyncio.Event().wait()
        finally:
            await runner.cleanup()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", type=int, default=8099, help="0 picks a free one")
    arguments = parser.parse_args()
    try:
        asyncio.run(serve(arguments.port))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
