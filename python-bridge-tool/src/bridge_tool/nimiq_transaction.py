"""Nimiq hashing, key and signing helpers shared by the transaction builders: locks
(`mint_tx_builder.py`), releases (`bridge_tx_builder.py`) and creations (`creation_tx_builder.py`).
"""

import hashlib


def blake2b_hash(data: bytes) -> bytes:
    """Compute Blake2b hash (32 bytes)."""
    return hashlib.blake2b(data, digest_size=32).digest()


# Cryptographic helper functions using standard Python libraries


def private_key_to_public_key(private_key_hex: str) -> bytes:
    """Convert hex private key to public key bytes.

    Args:
        private_key_hex: 64-character hex string (with or without 0x prefix)

    Returns:
        32-byte Ed25519 public key
    """
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    # Remove 0x prefix if present
    private_key_hex = private_key_hex.lower().replace("0x", "")

    # Convert to bytes
    private_key_bytes = bytes.fromhex(private_key_hex)

    # Create Ed25519 private key
    private_key = Ed25519PrivateKey.from_private_bytes(private_key_bytes)

    # Get public key
    public_key = private_key.public_key()

    # Serialize to raw bytes
    public_key_bytes = public_key.public_bytes(
        encoding=serialization.Encoding.Raw, format=serialization.PublicFormat.Raw
    )

    return public_key_bytes


def public_key_to_address(public_key: bytes) -> bytes:
    """Convert Ed25519 public key to Nimiq address.

    Args:
        public_key: 32-byte Ed25519 public key

    Returns:
        20-byte Nimiq address
    """
    # Nimiq address is the first 20 bytes of Blake2b hash of public key
    return blake2b_hash(public_key)[:20]


def sign_transaction(tx_data: bytes, private_key_hex: str) -> tuple:
    """Sign transaction data.

    Args:
        tx_data: Serialized transaction without proof
        private_key_hex: 64-character hex string (with or without 0x prefix)

    Returns:
        Tuple of (public_key_bytes, signature_bytes)
    """
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    # Remove 0x prefix if present
    private_key_hex = private_key_hex.lower().replace("0x", "")

    # Convert to bytes
    private_key_bytes = bytes.fromhex(private_key_hex)

    # Create Ed25519 private key
    private_key = Ed25519PrivateKey.from_private_bytes(private_key_bytes)

    # Sign the transaction
    signature = private_key.sign(tx_data)

    # Get public key
    public_key = private_key.public_key()
    public_key_bytes = public_key.public_bytes(
        encoding=serialization.Encoding.Raw, format=serialization.PublicFormat.Raw
    )

    return public_key_bytes, signature


def is_signed_by(address: bytes, content: bytes, public_key: bytes, signature: bytes) -> bool:
    """Whether `signature` is that of the basic account `address` on `content`."""
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    if public_key_to_address(public_key) != address:
        return False
    try:
        Ed25519PublicKey.from_public_bytes(public_key).verify(signature, content)
    except (InvalidSignature, ValueError):
        return False
    return True


def address_to_user_friendly(address_bytes: bytes) -> str:
    """Convert 20-byte address to Nimiq user-friendly format (NQ...).

    This is a simplified version - full implementation would include checksum.
    """
    # This is a placeholder - real implementation needs proper Nimiq address encoding
    hex_addr = address_bytes.hex().upper()
    return f"NQ{hex_addr[:2]} {hex_addr[2:6]} {hex_addr[6:10]} {hex_addr[10:14]} {hex_addr[14:18]} {hex_addr[18:22]} {hex_addr[22:26]} {hex_addr[26:30]} {hex_addr[30:34]} {hex_addr[34:38]}"
