"""Runtime configuration: a base ``config.toml`` plus in-memory overrides.

The server starts from a ``bridge_tool`` config file (or from nothing) and lets the
UI override endpoints, contract addresses and private keys for the life of the
process. Overrides are **never written back to disk** — restarting the server
returns to whatever ``config.toml`` says.

Secrets only ever leave this module redacted. To make round-tripping safe, an
update may leave a secret unchanged three ways: omit the field, send
:data:`UNCHANGED`, or send back the redacted string the UI was given.
"""

from __future__ import annotations

import logging
import threading
from dataclasses import asdict
from pathlib import Path
from typing import Any

from bridge_tool.config import BridgeConfig, ConfigurationError

from bridge_web.chains import chain_info, own_accounts

logger = logging.getLogger(__name__)

#: Fields the UI is allowed to override. Deliberately excludes retry/logging
#: knobs (not useful per-operation) and the dead ``wallet_*`` fields, which
#: ``BridgeConfig`` declares but nothing in ``bridge_tool`` ever reads.
OVERRIDABLE_FIELDS: tuple[str, ...] = (
    "nimiq_rpc_url",
    "evm_rpc_url",
    "bridge_monitor_url",
    "network_id",
    "evm_chain",
    "nimiq_private_key",
    "evm_private_key",
    "nimiq_oracle_address",
    "nimiq_bridge_address",
    "evm_oracle_address",
    "evm_bridge_address",
    "evm_oracle_start_block",
    "evm_bridge_start_block",
)

#: Block numbers: submitted as text like every other field, integers in the config.
INTEGER_FIELDS: frozenset[str] = frozenset({"evm_oracle_start_block", "evm_bridge_start_block"})

#: Fields whose values must never be sent to the browser in full.
SECRET_FIELDS: frozenset[str] = frozenset({"nimiq_private_key", "evm_private_key"})

#: Fields that may be cleared by submitting an empty string, and what they go back to.
OPTIONAL_FIELDS: dict[str, Any] = {
    "evm_chain": None,
    "nimiq_oracle_address": None,
    "nimiq_bridge_address": None,
    "evm_oracle_address": None,
    "evm_bridge_address": None,
    "evm_oracle_start_block": None,
    "evm_bridge_start_block": 0,
}

#: Explicit "leave this field alone" marker for update payloads.
UNCHANGED = "__unchanged__"

#: Marker inserted by :func:`redact_secret`; also how a redacted value is
#: recognised if the UI submits one back.
_REDACTION = "..."

#: Required fields, used to build a blank base when no config file was given so
#: that ``validate()`` produces its own "missing field" messages.
_BLANK_BASE: dict[str, Any] = {
    "nimiq_rpc_url": "",
    "evm_rpc_url": "",
    "bridge_monitor_url": "",
    "network_id": "",
    "nimiq_private_key": "",
    "evm_private_key": "",
}


def redact_secret(value: str | None) -> str | None:
    """Redact a private key for display, matching the CLI's ``config`` command."""
    if not value:
        return None
    if len(value) < 10:
        return "***"
    return f"{value[:6]}{_REDACTION}{value[-4:]}"


def _is_redacted(value: str) -> bool:
    """Whether a submitted value looks like something we already redacted."""
    return _REDACTION in value


def _block_number(name: str, value: str) -> int:
    if not (value.isascii() and value.isdigit()):
        raise ConfigurationError(f"Field '{name}' must be a block number, got '{value}'")
    return int(value)


class Settings:
    """Holds the base config and the session's overrides.

    Reads happen on the server's event loop while a job thread may be resolving
    :meth:`current` at the same time, so all state is guarded by a lock.
    """

    def __init__(self, config_path: Path | None = None) -> None:
        """Load the base configuration.

        Args:
            config_path: A ``bridge_tool`` ``config.toml``. When ``None`` the
                server starts unconfigured and every required field has to come
                from the UI.

        Raises:
            ConfigurationError: If the file exists but is unparseable or invalid.
        """
        self._lock = threading.Lock()
        self._config_path = config_path
        self._overrides: dict[str, Any] = {}

        if config_path is None:
            self._base: dict[str, Any] = dict(_BLANK_BASE)
            logger.info("No config file given; awaiting configuration from the UI")
        else:
            # from_file() validates before returning, so a bad file fails at
            # startup rather than at the first bridge operation.
            self._base = asdict(BridgeConfig.from_file(str(config_path)))
            logger.info("Loaded base configuration from %s", config_path)

    @property
    def config_path(self) -> Path | None:
        return self._config_path

    def _merged(self) -> dict[str, Any]:
        return {**self._base, **self._overrides}

    @staticmethod
    def _build(fields: dict[str, Any]) -> BridgeConfig:
        """Build and validate a config from a full field mapping.

        ``validate()`` mutates the instance (it strips the spaces out of Nimiq
        addresses), which is why a fresh instance is built every time rather than
        one being cached and handed around.
        """
        config = BridgeConfig(**fields)
        config.validate()
        return config

    def current(self) -> BridgeConfig:
        """Return the effective configuration.

        Returns:
            A freshly built, validated :class:`BridgeConfig`.

        Raises:
            ConfigurationError: If the merged configuration is incomplete or invalid.
        """
        with self._lock:
            return self._build(self._merged())

    def is_valid(self) -> bool:
        """Whether :meth:`current` would succeed."""
        try:
            self.current()
        except ConfigurationError:
            return False
        return True

    def apply(self, updates: dict[str, Any]) -> BridgeConfig:
        """Merge ``updates`` into the session overrides.

        The merge is atomic: if the result does not validate, nothing is kept and
        the previous overrides stay in force.

        Args:
            updates: Field name → new value. A field may be omitted, set to
                :data:`UNCHANGED`, or set to its redacted form to leave it alone.
                Optional fields accept ``""`` to clear them.

        Returns:
            The newly effective, validated :class:`BridgeConfig`.

        Raises:
            ConfigurationError: On an unknown field, a non-string value, or a
                merged configuration that fails validation.
        """
        unknown = sorted(set(updates) - set(OVERRIDABLE_FIELDS))
        if unknown:
            raise ConfigurationError(
                f"Unknown configuration field(s): {', '.join(unknown)}. "
                f"Allowed: {', '.join(OVERRIDABLE_FIELDS)}"
            )

        accepted: dict[str, Any] = {}
        for name, raw in updates.items():
            if raw is None or raw == UNCHANGED:
                continue
            if not isinstance(raw, str):
                raise ConfigurationError(
                    f"Field '{name}' must be a string, got {type(raw).__name__}"
                )

            value = raw.strip()

            # A redacted secret submitted back means "keep what you have". Without
            # this, a UI that simply echoes its form would overwrite a real key
            # with the ellipsis it was shown.
            if name in SECRET_FIELDS and _is_redacted(value):
                logger.debug("Ignoring redacted value submitted for %s", name)
                continue

            if value == "" and name in OPTIONAL_FIELDS:
                accepted[name] = OPTIONAL_FIELDS[name]
                continue

            accepted[name] = _block_number(name, value) if name in INTEGER_FIELDS else value

        with self._lock:
            candidate = {**self._overrides, **accepted}
            # Validate before committing so a bad update cannot leave the server
            # in a state where nothing works.
            config = self._build({**self._base, **candidate})
            self._overrides = candidate

        logger.info("Applied configuration overrides: %s", sorted(accepted))
        return config

    def reset(self) -> None:
        """Drop all overrides, returning to the loaded ``config.toml``."""
        with self._lock:
            self._overrides = {}
        logger.info("Configuration overrides reset")

    def snapshot(self) -> dict[str, Any]:
        """A JSON-safe view of the configuration, with secrets redacted.

        Never returns a private key in full — that is the whole point of this
        method, and the reason handlers should not reach for :meth:`current`
        when rendering.
        """
        with self._lock:
            merged = self._merged()
            overridden = sorted(self._overrides)

        values: dict[str, str | None] = {}
        for name in OVERRIDABLE_FIELDS:
            value = merged.get(name)
            if name in SECRET_FIELDS:
                values[name] = redact_secret(value)
            elif name in INTEGER_FIELDS:
                values[name] = None if value is None else str(value)
            else:
                values[name] = value or None

        error: str | None = None
        accounts: dict[str, str] | None = None
        evm: dict[str, Any] | None = None
        try:
            config = self.current()
            accounts = own_accounts(config)
            evm = chain_info(config)
        except ConfigurationError as exc:
            error = str(exc)

        return {
            "config_path": str(self._config_path) if self._config_path else None,
            "valid": error is None,
            "error": error,
            "values": values,
            "accounts": accounts,
            "evm": evm,
            "overridden": overridden,
            "secret_fields": sorted(SECRET_FIELDS),
            "optional_fields": sorted(OPTIONAL_FIELDS),
            "unchanged_sentinel": UNCHANGED,
        }
