"""Web app for the EVM-Nimiq bridge.

A thin aiohttp server over :class:`bridge_tool.BridgeOrchestrator`, and the page it serves. Users
sign with their own wallets: the server holds no keys. It reads the chains, prepares what the
wallets sign as ``bridge_tool`` does, and passes signed Nimiq transactions on.
"""

from bridge_web_app.app import create_app

__version__ = "0.1.0"

__all__ = ["__version__", "create_app"]
