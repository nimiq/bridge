#!/bin/bash
# Installation script for EVM-Nimiq Bridge Tool

set -e

echo "Installing EVM-Nimiq Bridge Tool dependencies..."

# Install main dependencies
echo "Installing main dependencies..."
pip install -r requirements.txt

# Install the bridge tool in development mode. It was distributed as
# polygon-nimiq-bridge-tool before: uninstalled after this one is installed, that
# would remove the files both share, bridge-tool included, so it goes first.
echo "Installing bridge tool..."
pip uninstall -y polygon-nimiq-bridge-tool
pip install -e .

echo ""
echo "✓ Installation complete!"
echo ""
echo "You can now use the bridge tool:"
echo "  bridge-tool --config config.toml status"
