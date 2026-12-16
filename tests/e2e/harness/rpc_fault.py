"""Fault-injecting RPC proxies (Y-17, Y-27).

The relayer's two RPC endpoints are the seams D-05..D-07 are about: the
source-chain HTTP RPC can serve errors for a block range or refuse the
relayer's transactions, and the Nimiq RPC can stop accepting connections, drop
one right after an oracle update is sent, or answer the update without passing
it on. Each proxy runs on the host and the relayer container dials it via
`host.docker.internal`, so a test flips the failure on and off without touching
the chain nodes — the user's CLI and the probes keep talking to the chains
directly, which is what makes the scenario precisely "delayed, never lost": the
transfer is on chain the whole time, only the relayer's view of an RPC breaks.
`relayer_reconfigured` restarts the relayer through a proxy.
"""

import asyncio
import json
import socket
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import requests
from websockets.asyncio.client import connect as ws_connect
from websockets.asyncio.server import serve as ws_serve
from websockets.exceptions import ConnectionClosed, InvalidHandshake

from bridge_tool.nimiq_transaction import blake2b_hash

from . import configgen, stack, waits
from .probes import RelayerProbe

# Resolved inside the relayer container via extra_hosts in compose.yaml.
DOCKER_HOST_ALIAS = "host.docker.internal"
# Every way the relayer reads a block's logs: a block `eth_getLogs` refuses is read
# from its receipts.
LOG_READS = ("eth_getLogs", "eth_getBlockReceipts", "eth_getTransactionReceipt")


@contextmanager
def relayer_reconfigured(instance_dir, addresses, **settings):
    """Restart the relayer with `settings` for `configgen.render_relayer_config`,
    such as an RPC URL routed through a proxy, and with the plain config again
    afterwards. The database survives both restarts, so the persisted cursor
    carries over as it would for a real operator. Yields once both workers have
    started, so a fault injected then meets them at work."""
    try:
        configgen.render_relayer_config(instance_dir, addresses, **settings)
        stack.start_relayer()
        relayer = RelayerProbe()
        waits.wait_for_relayer_root(relayer)
        waits.wait_for_relayer_workers(lambda: stack.logs("relayer", tail=2000))
        yield relayer
    finally:
        configgen.render_relayer_config(instance_dir, addresses)
        stack.start_relayer()
        waits.wait_for_relayer_root(RelayerProbe())


class EvmRpcProxy:
    """HTTP JSON-RPC proxy that can answer selected methods with an error.

    Failing `LOG_READS` reproduces D-05: the monitor still sees the chain tip
    advance, but cannot read a block's logs, by range, by block hash or from its
    receipts, so it must hold the cursor rather than skip the block. Near the tip,
    where the e2e relayer reads, headers are still served, so the cursor passes
    the blocks whose bloom filter rules out the oracle's logs, up to the first
    that may hold some.
    """

    def __init__(self, upstream: str = stack.EVM_HTTP):
        self.upstream = upstream.rstrip("/")
        self.failing_methods: set[str] = set()
        self.failed_requests: list[str] = []
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def container_url(self) -> str:
        if self._server is None:
            raise RuntimeError("proxy is not started")
        return f"http://{DOCKER_HOST_ALIAS}:{self._server.server_address[1]}"

    def fail(self, *methods: str) -> None:
        self.failing_methods = set(methods)

    def heal(self) -> None:
        self.failing_methods = set()

    def _fault(self, item: dict) -> dict:
        return {
            "jsonrpc": "2.0",
            "id": item.get("id"),
            "error": {"code": -32000, "message": "injected fault: RPC error"},
        }

    def __enter__(self) -> "EvmRpcProxy":
        proxy = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802 - BaseHTTPRequestHandler's interface
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length)
                try:
                    payload = json.loads(raw)
                except ValueError:
                    payload = None

                items = payload if isinstance(payload, list) else [payload]
                methods = {i.get("method") for i in items if isinstance(i, dict)}
                if methods & proxy.failing_methods:
                    proxy.failed_requests.extend(sorted(methods))
                    faults = [proxy._fault(i) for i in items if isinstance(i, dict)]
                    body = json.dumps(
                        faults if isinstance(payload, list) else faults[0]
                    ).encode()
                    self.send_response(200)
                else:
                    try:
                        upstream = requests.post(
                            proxy.upstream,
                            data=raw,
                            headers={"Content-Type": "application/json"},
                            timeout=30,
                        )
                    except requests.RequestException as e:
                        self.send_error(502, f"upstream unreachable: {e}")
                        return
                    body = upstream.content
                    self.send_response(upstream.status_code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass  # keep pytest output readable

        self._server = ThreadingHTTPServer(("", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc):
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)


class NimiqRpcProxy:
    """TCP passthrough to the Nimiq node that can refuse new connections.

    Refusal is surgical on purpose: tunnels already established keep flowing,
    so the Nimiq->EVM worker's long-lived subscription survives while every
    fresh connect — which is how the EVM->Nimiq worker reaches Nimiq for
    each oracle update — dies at the handshake, before the update is sent.
    """

    def __init__(self, upstream: tuple[str, int] = ("127.0.0.1", 8648)):
        self.upstream = upstream
        self.refusing = False
        self.refused_connects = 0
        self._listener: socket.socket | None = None
        self._thread: threading.Thread | None = None
        self._tunnels: list[socket.socket] = []
        self._closed = False

    @property
    def container_url(self) -> str:
        if self._listener is None:
            raise RuntimeError("proxy is not started")
        return f"ws://{DOCKER_HOST_ALIAS}:{self._listener.getsockname()[1]}/ws"

    def refuse_new_connections(self) -> None:
        self.refusing = True

    def restore(self) -> None:
        self.refusing = False

    def _pump(self, src: socket.socket, dst: socket.socket) -> None:
        try:
            while True:
                data = src.recv(65536)
                if not data:
                    break
                dst.sendall(data)
        except OSError:
            pass
        finally:
            for sock in (src, dst):
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    def _accept_loop(self) -> None:
        while not self._closed:
            try:
                conn, _ = self._listener.accept()
            except OSError:
                break
            if self.refusing:
                self.refused_connects += 1
                conn.close()
                continue
            try:
                up = socket.create_connection(self.upstream, timeout=10)
            except OSError:
                conn.close()
                continue
            self._tunnels += [conn, up]
            for a, b in ((conn, up), (up, conn)):
                threading.Thread(target=self._pump, args=(a, b), daemon=True).start()

    def __enter__(self) -> "NimiqRpcProxy":
        self._listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._listener.bind(("", 0))
        self._listener.listen(16)
        self._thread = threading.Thread(target=self._accept_loop, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc):
        self._closed = True
        if self._listener is not None:
            self._listener.close()
        for sock in self._tunnels:
            try:
                sock.close()
            except OSError:
                pass
        if self._thread is not None:
            self._thread.join(timeout=5)


def _json(message) -> dict | None:
    """A JSON-RPC message, sent as a text or a binary frame, as a dict, or None for
    anything else."""
    try:
        parsed = json.loads(message)
    except (ValueError, TypeError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _raw_transaction(call: dict) -> str:
    """The transaction a `sendRawTransaction` call carries: by name, as the relayer
    sends it, or by position."""
    params = call.get("params")
    return str(params["raw_tx"] if isinstance(params, dict) else params[0])


class NimiqWsProxy:
    """WebSocket proxy to the Nimiq node that reads every JSON-RPC call (D-06, D-07).

    `NimiqRpcProxy` refuses whole connections, so an oracle update fails before it
    is sent. This proxy passes the relayer's messages through one by one, in the
    frames they came in (the relayer sends binary ones), and acts on its oracle
    updates, the only `sendRawTransaction` calls it makes:

    - `drop_after_send` passes an update to the node and the node's answer back,
      then closes the connection, before a block can include the update (D-06);
    - `swallow_sends` answers an update itself and never passes it on, as a node
      does that drops a transaction from its mempool: the node never sees it, so
      no block ever includes it, however often it is resubmitted (D-07).

    `sent` and `swallowed` hold the raw transactions, in order. A failure of the
    proxy itself reaches the relayer as a dropped connection, D-06's fault, so it
    is kept in `errors`: when the proxy exits, it is raised, or noted on the test's
    own failure.
    """

    def __init__(self, upstream: str = stack.NIMIQ_WS):
        self.upstream = upstream
        self.mode: str | None = None
        self.sent: list[str] = []
        self.swallowed: list[str] = []
        self.dropped = 0
        self.errors: list[Exception] = []
        self._loop: asyncio.AbstractEventLoop | None = None
        self._server = None
        self._port: int | None = None
        self._thread: threading.Thread | None = None

    @property
    def container_url(self) -> str:
        if self._port is None:
            raise RuntimeError("proxy is not started")
        return f"ws://{DOCKER_HOST_ALIAS}:{self._port}/ws"

    @property
    def local_url(self) -> str:
        """The proxy as the host reaches it."""
        if self._port is None:
            raise RuntimeError("proxy is not started")
        return f"ws://127.0.0.1:{self._port}/ws"

    def drop_after_send(self) -> None:
        self.mode = "drop"

    def swallow_sends(self) -> None:
        self.mode = "swallow"

    def heal(self) -> None:
        self.mode = None

    async def _handle(self, client) -> None:
        try:
            async with ws_connect(self.upstream, max_size=None) as node:
                await self._relay(client, node)
        except (ConnectionClosed, InvalidHandshake, OSError):
            pass
        except Exception as error:
            self.errors.append(error)

    async def _relay(self, client, node) -> None:
        # Ids of sends whose answer ends the connection, and whether one was answered:
        # from then on nothing more reaches the node.
        closing: set = set()
        dropping = False

        async def from_client() -> None:
            async for message in client:
                if dropping:
                    return
                call = _json(message)
                if call is not None and call.get("method") == "sendRawTransaction":
                    raw = _raw_transaction(call)
                    if self.mode == "swallow":
                        self.swallowed.append(raw)
                        # A hash no block has: the node never sees the transaction.
                        fake = blake2b_hash(raw.encode()).hex()
                        answer = {"data": fake, "metadata": None}
                        body = json.dumps(
                            {"jsonrpc": "2.0", "result": answer, "id": call.get("id")}
                        )
                        # Answered in the frame type it was asked in, as the node does.
                        binary = isinstance(message, bytes)
                        await client.send(body.encode() if binary else body)
                        continue
                    self.sent.append(raw)
                    if self.mode == "drop":
                        closing.add(call.get("id"))
                await node.send(message)

        async def from_node() -> None:
            nonlocal dropping
            async for message in node:
                answer = _json(message)
                if answer is not None and "id" in answer and answer["id"] in closing:
                    dropping = True
                    await client.send(message)
                    self.dropped += 1
                    await client.close()
                    return
                await client.send(message)

        tasks = {
            asyncio.ensure_future(from_client()),
            asyncio.ensure_future(from_node()),
        }
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        for task in done:
            task.result()  # a failure of the proxy itself must not pass silently

    def __enter__(self) -> "NimiqWsProxy":
        started = threading.Event()

        def run() -> None:
            self._loop = asyncio.new_event_loop()

            async def start() -> None:
                self._server = await ws_serve(self._handle, "0.0.0.0", 0, max_size=None)
                self._port = self._server.sockets[0].getsockname()[1]

            self._loop.run_until_complete(start())
            started.set()
            self._loop.run_forever()

        self._thread = threading.Thread(target=run, daemon=True)
        self._thread.start()
        if not started.wait(timeout=10):
            raise RuntimeError("the Nimiq WebSocket proxy did not start")
        return self

    def __exit__(self, exc_type, exc, tb):
        if self._loop is None:
            return

        async def stop() -> None:
            self._server.close()
            await self._server.wait_closed()

        asyncio.run_coroutine_threadsafe(stop(), self._loop).result(timeout=10)
        self._loop.call_soon_threadsafe(self._loop.stop)
        if self._thread is not None:
            self._thread.join(timeout=5)
        self._loop.close()
        if not self.errors:
            return
        failure = f"the Nimiq WebSocket proxy failed: {self.errors!r}"
        if exc is not None:
            exc.add_note(failure)
            return
        raise AssertionError(failure) from self.errors[0]
