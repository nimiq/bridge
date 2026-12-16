"""
CLI interface for the EVM-Nimiq Bridge Automation Tool.

This module provides command-line interface commands for:
- Initializing the bridge (deploying contracts)
- Executing burn transactions
- Checking bridge status
- Validating configuration
"""

import asyncio
import logging
import sys
from pathlib import Path

import click

from bridge_tool import burn_flow, deploy, lock_flow
from bridge_tool.config import BridgeConfig, ConfigurationError
from bridge_tool.logging_config import setup_logging
from bridge_tool.orchestrator import BridgeOrchestrator, BridgeOrchestratorError

logger = logging.getLogger(__name__)


class CLIContext:
    """Context object passed between CLI commands."""

    def __init__(self):
        self.config: BridgeConfig | None = None
        self.config_path: str | None = None
        self.log_level: str = "INFO"

    def orchestrator(self) -> BridgeOrchestrator:
        """A new orchestrator for the loaded configuration."""
        assert self.config is not None
        return BridgeOrchestrator(self.config)


@click.group()
@click.option(
    "--config",
    type=click.Path(exists=True, dir_okay=False, path_type=Path),
    help="Path to configuration file (TOML format)",
)
@click.option(
    "--log-level",
    type=click.Choice(["DEBUG", "INFO", "WARNING", "ERROR"], case_sensitive=False),
    default="INFO",
    help="Set logging level",
)
@click.pass_context
def cli(ctx: click.Context, config: Path | None, log_level: str):
    """EVM-Nimiq Bridge Automation Tool

    A CLI tool for automating cross-chain token transfers between
    an EVM chain and Nimiq.

    \b
    Available Commands:
      deploy  - Deploy a bridge instance on the EVM chain and on Nimiq
      init    - Deploy Oracle and Bridge contracts
      burn    - Execute a burn transaction (EVM → Nimiq)
      lock    - Lock NIM on Nimiq for minting on the EVM chain
      mint    - Mint the wNIM of a lock on the EVM chain
      status  - Display bridge status and configuration
      config  - Validate and display current configuration

    \b
    Examples:
      # Initialize the bridge
      bridge-tool --config config.toml init

      # Execute a burn transaction (EVM → Nimiq)
      bridge-tool --config config.toml burn NQ07... 10.5

      # Lock NIM on Nimiq, then mint it on the EVM chain (Nimiq → EVM)
      bridge-tool --config config.toml lock 0x742d...bEb0 1.0
      bridge-tool --config config.toml mint 8100...d55f

      # Check bridge status
      bridge-tool --config config.toml status

    For more information on a specific command, use:
      bridge-tool COMMAND --help
    """
    # Initialize context
    ctx.obj = CLIContext()
    ctx.obj.log_level = log_level.upper()

    # Setup logging
    setup_logging(ctx.obj.log_level)

    # Load configuration
    try:
        if config:
            ctx.obj.config_path = str(config)
            ctx.obj.config = BridgeConfig.from_file(str(config))
            logger.info(f"Loaded configuration from {config}")
        else:
            ctx.obj.config = BridgeConfig.from_env()
            logger.info("Loaded configuration from environment variables")

        # Validate configuration
        ctx.obj.config.validate()
        logger.debug("Configuration validated successfully")

    except ConfigurationError as e:
        click.echo(f"✗ Configuration error: {e}", err=True)
        click.echo("\nHint: Use --config to specify a configuration file", err=True)
        click.echo("      or set environment variables (see documentation)", err=True)
        sys.exit(1)
    except FileNotFoundError as e:
        click.echo(f"✗ Configuration file not found: {e}", err=True)
        sys.exit(1)
    except Exception as e:
        click.echo(f"✗ Failed to load configuration: {e}", err=True)
        sys.exit(1)


def run_async(coro):
    """Helper to run async coroutines in Click commands."""
    return asyncio.run(coro)


def main():
    """Main entry point for the CLI."""
    cli()


if __name__ == "__main__":
    main()

cli.add_command(deploy.deploy)
cli.add_command(burn_flow.init)
cli.add_command(burn_flow.burn)
cli.add_command(burn_flow.release)
cli.add_command(lock_flow.lock)
cli.add_command(lock_flow.mint)


@cli.command()
@click.pass_context
def status(ctx: click.Context):
    """Display bridge status and configuration.

    This command shows:
    - Network configuration (RPC endpoints, network ID)
    - Contract addresses (Oracle and Bridge)
    - Connection status to both blockchains

    \b
    Example:
      bridge-tool --config config.toml status
    """
    config = ctx.obj.config

    click.echo("Bridge Status")
    click.echo("=" * 60)
    click.echo()

    async def _status():
        async with BridgeOrchestrator(config) as orchestrator:
            try:
                status_info = await orchestrator.get_status()

                click.echo("Network Configuration:")
                click.echo(f"  Network ID:              {status_info['network_id']}")
                click.echo(f"  Nimiq RPC:               {status_info['nimiq_rpc_url']}")
                click.echo(f"  EVM RPC:                 {status_info['evm_rpc_url']}")
                click.echo(f"  Bridge Monitor:          {status_info['bridge_monitor_url']}")
                click.echo()

                click.echo("Contract Addresses:")
                oracle_addr = status_info.get("oracle_address", "Not configured")
                bridge_addr = status_info.get("bridge_address", "Not configured")
                click.echo(f"  Oracle Contract:         {oracle_addr}")
                click.echo(f"  Bridge Contract:         {bridge_addr}")
                click.echo()

                click.echo("Connection Status:")
                nimiq_status = (
                    "✓ Connected" if status_info.get("nimiq_connected") else "✗ Not connected"
                )
                evm_status = (
                    "✓ Connected" if status_info.get("evm_connected") else "✗ Not connected"
                )
                monitor_status = (
                    "✓ Connected" if status_info.get("monitor_connected") else "✗ Not connected"
                )

                click.echo(f"  Nimiq:                   {nimiq_status}")
                click.echo(f"  EVM:                     {evm_status}")
                click.echo(f"  Bridge Monitor:          {monitor_status}")
                click.echo()

                if status_info.get("nimiq_block_height"):
                    click.echo("Blockchain Info:")
                    click.echo(f"  Nimiq Block Height:      {status_info['nimiq_block_height']}")
                    if status_info.get("evm_block_height"):
                        click.echo(f"  EVM Block Height:        {status_info['evm_block_height']}")
                    click.echo()

            except BridgeOrchestratorError as e:
                click.echo(f"✗ Failed to get status: {e}", err=True)
                click.echo("\nHint: Check that your RPC endpoints are accessible", err=True)
                sys.exit(1)
            except Exception as e:
                logger.exception("Unexpected error getting status")
                click.echo(f"✗ Unexpected error: {e}", err=True)
                sys.exit(1)

    run_async(_status())


@cli.command(name="config")
@click.pass_context
def config_cmd(ctx: click.Context):
    """Validate and display current configuration.

    This command shows the current configuration with sensitive
    information (private keys) redacted for security.

    \b
    Example:
      bridge-tool --config config.toml config
    """
    config = ctx.obj.config

    click.echo("Configuration")
    click.echo("=" * 60)
    click.echo()

    # Redact private keys for display
    def redact_key(key: str) -> str:
        """Redact private key, showing only first 6 and last 4 characters."""
        if not key:
            return "Not set"
        if len(key) < 10:
            return "***"
        return f"{key[:6]}...{key[-4:]}"

    click.echo("Network Configuration:")
    click.echo(f"  Network ID:              {config.network_id}")
    click.echo(f"  Nimiq RPC URL:           {config.nimiq_rpc_url}")
    click.echo(f"  EVM RPC URL:             {config.evm_rpc_url}")
    click.echo(f"  Bridge Monitor URL:      {config.bridge_monitor_url}")
    click.echo()

    click.echo("Private Keys:")
    click.echo(f"  Nimiq Private Key:       {redact_key(config.nimiq_private_key)}")
    click.echo(f"  EVM Private Key:         {redact_key(config.evm_private_key)}")
    click.echo()

    click.echo("Contract Addresses:")
    oracle_addr = config.nimiq_oracle_address or "Not configured"
    bridge_addr = config.nimiq_bridge_address or "Not configured"
    click.echo(f"  Oracle Contract:         {oracle_addr}")
    click.echo(f"  Bridge Contract:         {bridge_addr}")
    click.echo()

    click.echo("Retry Configuration:")
    click.echo(f"  Max Retries:             {config.max_retries}")
    click.echo(f"  Initial Retry Delay:     {config.initial_retry_delay}s")
    click.echo(f"  Max Retry Delay:         {config.max_retry_delay}s")
    click.echo()

    click.echo("Logging:")
    click.echo(f"  Log Level:               {config.log_level}")
    click.echo()

    click.echo("✓ Configuration is valid")
