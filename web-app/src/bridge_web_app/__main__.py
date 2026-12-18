"""Command-line entry point: ``bridge-web-app``."""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

from aiohttp import web

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8090


def default_data_dir() -> Path:
    """Next to the source when run from a checkout, else in the user's state directory."""
    project = Path(__file__).resolve().parents[2]
    if (project / "pyproject.toml").is_file():
        return project / "data"
    state = os.environ.get("XDG_STATE_HOME") or Path.home() / ".local" / "state"
    return Path(state) / "bridge-web-app"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="bridge-web-app",
        description="Web app for the EVM-Nimiq bridge. Users sign with their own wallets.",
    )
    parser.add_argument(
        "--config",
        type=Path,
        required=True,
        action="append",
        metavar="PATH",
        help="A bridge-tool config.toml that names the endpoints and contracts of a bridge. Its "
        "private keys are ignored, and it is read once, at startup. Give it once for each bridge "
        "to serve, or name a directory for all its .toml files, in the order of their names. "
        "The bridges must be on one Nimiq network, each on an EVM chain of its own. A first "
        "visit leads to the first one.",
    )
    parser.add_argument(
        "--hub-url",
        metavar="URL",
        help="The Nimiq Hub users sign with (default: the network's; http://localhost:8080 on the "
        "local devnet).",
    )
    parser.add_argument(
        "--host",
        default=DEFAULT_HOST,
        help=f"Interface to bind (default: {DEFAULT_HOST}). Serve the public through a reverse "
        "proxy with TLS: wallets need a secure origin.",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=DEFAULT_PORT,
        help=f"Port to listen on (default: {DEFAULT_PORT}).",
    )
    parser.add_argument(
        "--data",
        type=Path,
        default=None,
        metavar="DIR",
        help="Directory for what was read from the EVM chains, one file for each bridge, which a "
        "restart continues from (default: data next to the web app's source). The files may be "
        "deleted.",
    )
    parser.add_argument(
        "--log-level",
        default="INFO",
        choices=["DEBUG", "INFO", "WARNING", "ERROR"],
        type=str.upper,
        help="Logging verbosity (default: INFO).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    try:
        from bridge_tool.config import ConfigurationError
        from bridge_tool.logging_config import setup_logging
    except ImportError:
        print(
            "✗ Could not import bridge_tool. Install the sibling package first:\n"
            "    pip install -e ../python-bridge-tool\n"
            "  or run ./install.sh",
            file=sys.stderr,
        )
        return 1

    from bridge_web_app import app as web_app
    from bridge_web_app.config import load_configs

    setup_logging(args.log_level)

    try:
        configs = load_configs(args.config, args.hub_url)
    except ConfigurationError as exc:
        print(f"✗ Configuration error: {exc}", file=sys.stderr)
        return 1

    if not (web_app.STATIC_DIR / "index.html").is_file():
        print(
            "✗ The page is not built. Run ./install.sh, or pnpm build in web-app.", file=sys.stderr
        )
        return 1

    app = web_app.create_app(
        configs, data_dir=args.data or default_data_dir(), static_dir=web_app.STATIC_DIR
    )
    print(f"Bridge web app listening on http://{args.host}:{args.port}", file=sys.stderr)
    # No access log: it would tie visitors' IP addresses to their accounts on both chains.
    web.run_app(app, host=args.host, port=args.port, print=None, access_log=None)
    return 0


if __name__ == "__main__":
    sys.exit(main())
