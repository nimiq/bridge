"""Command-line entry point: ``bridge-web``."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from aiohttp import web

from bridge_web.app import create_app

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8080


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="bridge-web",
        description="Web UI for the EVM-Nimiq bridge tool (status, lock, mint, burn, release).",
    )
    parser.add_argument(
        "--config",
        type=Path,
        default=None,
        metavar="PATH",
        help=(
            "Path to a bridge-tool config.toml. Optional: without it the server "
            "still starts and the endpoints can be configured from the UI."
        ),
    )
    parser.add_argument(
        "--host",
        default=DEFAULT_HOST,
        help=(
            f"Interface to bind (default: {DEFAULT_HOST}). The server signs with the "
            "private keys from the config, so only widen this on a trusted network."
        ),
    )
    parser.add_argument(
        "--port",
        type=int,
        default=DEFAULT_PORT,
        help=f"Port to listen on (default: {DEFAULT_PORT}).",
    )
    parser.add_argument(
        "--history",
        type=Path,
        default=None,
        metavar="PATH",
        help=(
            "File that records what was sent, and with it which transfers are unfinished "
            "(default: data/history.jsonl next to the web UI's source)."
        ),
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
        from bridge_tool.logging_config import setup_logging
    except ImportError:
        print(
            "✗ Could not import bridge_tool. Install the sibling package first:\n"
            "    pip install -e ../python-bridge-tool\n"
            "  or run ./install.sh",
            file=sys.stderr,
        )
        return 1

    setup_logging(args.log_level)

    if args.config is not None and not args.config.is_file():
        print(f"✗ Config file not found: {args.config}", file=sys.stderr)
        return 1

    if args.host != DEFAULT_HOST:
        print(
            f"⚠ Binding to {args.host} — this server holds unlocked private keys.",
            file=sys.stderr,
        )

    from bridge_tool.config import ConfigurationError

    from bridge_web.history import default_history_path

    history_path = args.history or default_history_path()
    try:
        app = create_app(config_path=args.config, history_path=history_path)
    except ConfigurationError as exc:
        # Fail at startup rather than at the first bridge operation.
        print(f"✗ Configuration error: {exc}", file=sys.stderr)
        return 1

    print(f"Bridge web UI listening on http://{args.host}:{args.port}", file=sys.stderr)
    web.run_app(app, host=args.host, port=args.port, print=None)
    return 0


if __name__ == "__main__":
    sys.exit(main())
