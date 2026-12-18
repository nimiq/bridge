#!/bin/bash
# Installation script for the EVM-Nimiq Bridge Web App

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOL_DIR="$(cd "$SCRIPT_DIR/../python-bridge-tool" && pwd)"

echo "Installing EVM-Nimiq Bridge Web App..."

# The page is built with Vite+, which needs Node 22.18 or later.
if ! command -v node >/dev/null 2>&1; then
    echo "✗ Node is missing. Install Node 22.18 or later to build the page: https://nodejs.org" >&2
    exit 1
fi
if ! node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)'; then
    echo "✗ Node $(node --version) is too old to build the page. Install Node 22.18 or later." >&2
    exit 1
fi

# Node's corepack can bring pnpm, without asking whether it may. Newer versions of Node come without it.
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
if command -v pnpm >/dev/null 2>&1; then
    PNPM=(pnpm)
elif command -v corepack >/dev/null 2>&1; then
    PNPM=(corepack pnpm)
else
    echo "✗ pnpm is missing. Install it to build the page: https://pnpm.io/installation" >&2
    exit 1
fi

echo "Building the page..."
(cd "$SCRIPT_DIR" && "${PNPM[@]}" install --frozen-lockfile && "${PNPM[@]}" build)

# The web app imports bridge_tool directly, so the sibling CLI package has to be
# installed first — that also satisfies this package's dependency on it.
echo "Installing bridge tool from $TOOL_DIR..."
pip install -e "$TOOL_DIR"

echo "Installing web app..."
pip install -e "$SCRIPT_DIR"

echo ""
echo "✓ Installation complete!"
echo ""
echo "You can now start the web app, with a config.toml that names your bridge:"
echo "  bridge-web-app --config config.toml"
echo ""
echo "Then open http://127.0.0.1:8090"
