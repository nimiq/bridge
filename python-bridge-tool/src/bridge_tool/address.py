"""Address validation and conversion utilities for Nimiq addresses.

This module provides functions to validate Nimiq user-friendly addresses,
verify their checksums, and convert them to byte representations.

Nimiq addresses use an IBAN-like format:
- Format: NQ## #### #### #### #### #### #### #### ####
- Total: 36 characters without spaces (44 with spaces)
- Structure: "NQ" + 2 check digits + 32 base32 characters
- Checksum: IBAN mod-97 algorithm
"""

# Base32 alphabet used by Nimiq (RFC 4648 without padding)
NIMIQ_ALPHABET = "0123456789ABCDEFGHJKLMNPQRSTUVXY"


class AddressError(Exception):
    """Exception raised for address validation or conversion errors.

    Error messages are automatically sanitized to prevent private key exposure.
    """

    def __init__(self, message: str):
        """Initialize exception with sanitized message.

        Args:
            message: The error message (will be sanitized)
        """
        from bridge_tool.security import sanitize_error_message

        sanitized_message = sanitize_error_message(message)
        super().__init__(sanitized_message)


def validate_nimiq_address(address: str) -> bool:
    """Validate a Nimiq user-friendly address format.

    Checks that the address:
    - Starts with "NQ"
    - Has correct length (36 chars without spaces, 44 with spaces)
    - Contains only valid base32 characters
    - Has a valid checksum

    Args:
        address: The Nimiq address to validate (with or without spaces)

    Returns:
        True if the address is valid, False otherwise

    Examples:
        >>> validate_nimiq_address("NQ07 0000 0000 0000 0000 0000 0000 0000 0000 0000")
        True
        >>> validate_nimiq_address("NQ070000000000000000000000000000000000000000")
        True
        >>> validate_nimiq_address("XX07 0000 0000 0000 0000 0000 0000 0000 0000 0000")
        False
    """
    if not isinstance(address, str):
        return False

    # Remove spaces for validation
    address_clean = address.replace(" ", "")

    # Check prefix
    if not address_clean.startswith("NQ"):
        return False

    # Check length (36 characters total: NQ + 2 check digits + 32 data chars)
    if len(address_clean) != 36:
        return False

    # Check that all characters after NQ are valid base32
    data_part = address_clean[2:]
    if not all(c in NIMIQ_ALPHABET for c in data_part):
        return False

    # Verify checksum
    return verify_address_checksum(address_clean)


def verify_address_checksum(address: str) -> bool:
    """Verify the checksum of a Nimiq address using IBAN mod-97 algorithm.

    The checksum is computed using the IBAN standard:
    1. Move the first 4 characters (NQ + 2 check digits) to the end
    2. Replace letters with numbers (A=10, B=11, ..., Z=35)
    3. Compute mod 97 of the resulting number
    4. Valid if result equals 1

    Args:
        address: The Nimiq address without spaces

    Returns:
        True if the checksum is valid, False otherwise

    Examples:
        >>> verify_address_checksum("NQ070000000000000000000000000000000000000000")
        True
    """
    if not isinstance(address, str):
        return False

    # Remove spaces if present
    address_clean = address.replace(" ", "")

    # Must start with NQ and be 36 characters
    if not address_clean.startswith("NQ") or len(address_clean) != 36:
        return False

    # Rearrange: move first 4 chars to end
    rearranged = address_clean[4:] + address_clean[:4]

    # Convert to numeric string (A=10, B=11, ..., Z=35)
    numeric_string = ""
    for char in rearranged:
        if char.isdigit():
            numeric_string += char
        elif char.isalpha():
            # A=10, B=11, ..., Z=35
            numeric_string += str(ord(char.upper()) - ord("A") + 10)
        else:
            return False

    # Compute mod 97
    try:
        checksum = int(numeric_string) % 97
        return checksum == 1
    except ValueError:
        return False


def nimiq_address_to_bytes(address: str) -> bytes:
    """Convert a Nimiq user-friendly address to 20-byte representation.

    The conversion process:
    1. Validate the address format and checksum
    2. Extract the 32-character data part (after NQ and check digits)
    3. Decode from base32 to bytes
    4. Return exactly 20 bytes

    Args:
        address: The Nimiq address (with or without spaces)

    Returns:
        20-byte representation of the address

    Raises:
        AddressError: If the address is invalid or cannot be converted

    Examples:
        >>> addr = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000 0000"
        >>> bytes_addr = nimiq_address_to_bytes(addr)
        >>> len(bytes_addr)
        20
    """
    # Remove spaces
    address_clean = address.replace(" ", "")

    # Validate the address
    if not validate_nimiq_address(address_clean):
        raise AddressError(f"Invalid Nimiq address: {address}")

    # Extract the data part (skip "NQ" and 2 check digits)
    data_part = address_clean[4:]

    # Decode from base32
    try:
        address_bytes = _base32_decode(data_part)
    except Exception as e:
        raise AddressError(f"Failed to decode address: {e}") from e

    # Verify we got exactly 20 bytes
    if len(address_bytes) != 20:
        raise AddressError(f"Address decoded to {len(address_bytes)} bytes, expected 20")

    return address_bytes


def _base32_decode(encoded: str) -> bytes:
    """Decode a base32 string using Nimiq's alphabet.

    Args:
        encoded: Base32 encoded string (32 characters)

    Returns:
        Decoded bytes (20 bytes)

    Raises:
        ValueError: If the encoded string is invalid
    """
    if len(encoded) != 32:
        raise ValueError(f"Expected 32 characters, got {len(encoded)}")

    # Build reverse lookup table
    char_to_value = {char: idx for idx, char in enumerate(NIMIQ_ALPHABET)}

    # Decode 5 bits at a time
    bits = 0
    bit_count = 0
    result = bytearray()

    for char in encoded:
        if char not in char_to_value:
            raise ValueError(f"Invalid character in base32 string: {char}")

        value = char_to_value[char]
        bits = (bits << 5) | value
        bit_count += 5

        # Extract bytes when we have at least 8 bits
        while bit_count >= 8:
            bit_count -= 8
            byte = (bits >> bit_count) & 0xFF
            result.append(byte)
            bits &= (1 << bit_count) - 1

    return bytes(result)


def bytes_to_nimiq_address(address_bytes: bytes) -> str:
    """Convert 20-byte address to Nimiq user-friendly format.

    Args:
        address_bytes: 20-byte address

    Returns:
        Nimiq address in user-friendly format (NQ## + 32 base32 chars)

    Raises:
        AddressError: If the address bytes are invalid

    Examples:
        >>> bytes_to_nimiq_address(bytes.fromhex("0000000000000000000000000000000000000000"))
        'NQ07 0000 0000 0000 0000 0000 0000 0000 0000'
    """
    if len(address_bytes) != 20:
        raise AddressError(f"Address must be 20 bytes, got {len(address_bytes)}")

    # Encode to base32
    encoded = _base32_encode(address_bytes)

    # Calculate checksum using IBAN mod-97
    # Convert to IBAN format: move "NQ00" to end and replace letters with numbers
    iban_string = encoded + "NQ00"
    iban_numeric = ""
    for char in iban_string:
        if char.isdigit():
            iban_numeric += char
        else:
            # A=10, B=11, ..., Z=35
            iban_numeric += str(ord(char) - ord("A") + 10)

    # Calculate checksum
    checksum = 98 - (int(iban_numeric) % 97)
    checksum_str = f"{checksum:02d}"

    # Build address: NQ + checksum + encoded
    address = f"NQ{checksum_str}{encoded}"

    # Format with spaces
    return format_nimiq_address(address)


def _base32_encode(data: bytes) -> str:
    """Encode bytes to base32 using Nimiq's alphabet.

    Args:
        data: Bytes to encode (20 bytes)

    Returns:
        Base32 encoded string (32 characters)

    Raises:
        ValueError: If data is not 20 bytes
    """
    if len(data) != 20:
        raise ValueError(f"Expected 20 bytes, got {len(data)}")

    # Encode 5 bits at a time
    bits = 0
    bit_count = 0
    result = []

    for byte in data:
        bits = (bits << 8) | byte
        bit_count += 8

        # Extract 5-bit chunks
        while bit_count >= 5:
            bit_count -= 5
            index = (bits >> bit_count) & 0x1F
            result.append(NIMIQ_ALPHABET[index])
            bits &= (1 << bit_count) - 1

    # Handle remaining bits
    if bit_count > 0:
        index = (bits << (5 - bit_count)) & 0x1F
        result.append(NIMIQ_ALPHABET[index])

    return "".join(result)


def format_nimiq_address(address: str) -> str:
    """Format a Nimiq address with spaces for readability.

    Converts an address to the standard format with spaces every 4 characters:
    NQ## #### #### #### #### #### #### #### ####

    Args:
        address: The Nimiq address (with or without spaces)

    Returns:
        Formatted address with spaces

    Raises:
        AddressError: If the address is invalid

    Examples:
        >>> format_nimiq_address("NQ070000000000000000000000000000000000000000")
        'NQ07 0000 0000 0000 0000 0000 0000 0000 0000 0000'
    """
    # Remove existing spaces
    address_clean = address.replace(" ", "")

    # Validate
    if not validate_nimiq_address(address_clean):
        raise AddressError(f"Invalid Nimiq address: {address}")

    # Insert spaces every 4 characters
    formatted = ""
    for i in range(0, len(address_clean), 4):
        if i > 0:
            formatted += " "
        formatted += address_clean[i : i + 4]

    return formatted


# ---------------------------------------------------------------------------
# Ethereum address helpers (used by the Nimiq -> EVM mint flow).
# Kept here so the bridge tool has a single place for both chains' address
# parsing/validation, mirroring how the Rust oracle-demo exposes
# `validate_eth_address`.
# ---------------------------------------------------------------------------


def validate_eth_address(address: str) -> bool:
    """Return True if `address` is a syntactically valid Ethereum address.

    Accepts the canonical 0x-prefixed 20-byte hex form (42 chars total). Does
    NOT enforce EIP-55 mixed-case checksumming — the EvmBridge contract
    treats addresses case-insensitively, so we accept any casing here.

    Examples:
        >>> validate_eth_address("0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb0")
        True
        >>> validate_eth_address("742d35Cc6634C0532925a3b844Bc9e7595f0bEb0")
        False
        >>> validate_eth_address("0x123")
        False
    """
    if not isinstance(address, str):
        return False
    if not address.startswith("0x"):
        return False
    if len(address) != 42:
        return False
    hex_part = address[2:]
    return all(c in "0123456789abcdefABCDEF" for c in hex_part)


def eth_address_to_bytes(address: str) -> bytes:
    """Convert a 0x-prefixed Ethereum address to its 20-byte representation.

    Raises:
        AddressError: If the address fails `validate_eth_address`.
    """
    if not validate_eth_address(address):
        raise AddressError(f"Invalid Ethereum address: {address}")
    return bytes.fromhex(address[2:])
