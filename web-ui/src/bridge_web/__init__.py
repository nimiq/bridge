"""Web UI for the Polygon-Nimiq bridge tool.

A thin aiohttp server over :class:`bridge_tool.BridgeOrchestrator`. All transaction
building, signing and serialization stays in ``bridge_tool`` — this package only
exposes the ``status``, ``mint`` and ``burn`` flows over HTTP and streams their
progress to the browser.
"""

from bridge_web.app import create_app

__version__ = "0.1.0"

__all__ = ["__version__", "create_app"]
