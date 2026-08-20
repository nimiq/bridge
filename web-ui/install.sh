#!/bin/bash
# Installation script for the Polygon-Nimiq Bridge Web UI

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOL_DIR="$(cd "$SCRIPT_DIR/../python-bridge-tool" && pwd)"

echo "Installing Polygon-Nimiq Bridge Web UI..."

# The web UI imports bridge_tool directly, so the sibling CLI package has to be
# installed first — that also satisfies this package's dependency on it.
echo "Installing bridge tool from $TOOL_DIR..."
pip install -e "$TOOL_DIR"

echo "Installing web UI..."
pip install -e "$SCRIPT_DIR"

echo ""
echo "✓ Installation complete!"
echo ""
echo "You can now start the web UI:"
echo "  bridge-web --config ../python-bridge-tool/config.toml"
echo ""
echo "Then open http://127.0.0.1:8080"
