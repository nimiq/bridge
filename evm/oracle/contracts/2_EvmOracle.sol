// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import "./1_IOracle.sol";
import "@nimiq/blake2b/contracts/Blake2b.sol";

/// @title EVM oracle: validated Nimiq macro-header store
/// @notice Stores Nimiq macro block headers in order, every one or, deployed with a header interval
///         of one epoch, only the election blocks, after checking that each follows from the
///         previous one, as its block hash in a ring buffer of Merkle nodes. It knows Nimiq's
///         header format, not the bridge: consumers prove what they need from a header's fields.
/// @dev Ring rule: writing global index `i` sets
///      `buffer[i mod WINDOW_SIZE] = blake2b256(buffer[i mod WINDOW_SIZE] ++ blockHash_i)`, zero on
///      first use. A proof that ends in a slot never expires; it grows one node per rotation.
///
///      Header layouts are per protocol version: the owner sets the format of the next version
///      before it activates on Nimiq. Once the oracle has read a header of a version, the fields it
///      checks are fixed; the roots, which it never reads, stay correctable.
///
///      The checks catch software faults (wrong, skipped, reordered or wrong-network headers). They do
///      not verify the validators' justification, so the owner is still trusted against deliberate
///      forgery.
contract EvmOracle is IOracle {
    /// @dev Size of the ring buffer.
    uint256 public constant WINDOW_SIZE = 1024;

    /// @notice Maximum length of data accepted by {forward}. A forwarded record (20-byte source
    ///         plus data) and a full-depth Merkle path must fit a Nimiq release, whose payload and
    ///         path share 4,897 bytes; 4,897 - 20 - 32 * 32 leaves about 3,850.
    uint256 public constant MAX_FORWARD_DATA_LENGTH = 3584;

    /// @dev Every header format must be longer than this, the length of an MMR node. A ring node is
    ///      64 bytes, so neither can pass as a header in a proof.
    uint256 private constant MMR_NODE_LENGTH = 72;

    // Every header version starts with the network id and the version.
    uint256 private constant OFF_NETWORK = 0;
    uint256 private constant OFF_VERSION = 1;
    uint256 private constant PREFIX_LENGTH = 3;

    /// @notice Height of the election block the header chain starts from. The anchor is not
    ///         stored as a header; its hash is the first header's parent election hash.
    uint32 public immutable anchorHeight;
    /// @notice Nimiq's epoch length, the blocks from one election block to the next. Election
    ///         blocks are counted from the anchor, which the constructor requires to be an
    ///         election block of the network: a network's genesis need not be a multiple of the
    ///         epoch length.
    uint32 public immutable blocksPerEpoch;
    /// @notice Blocks from one stored header to the next, chosen at deployment: a whole number of
    ///         Nimiq batches that divides the epoch. One batch stores every macro block, one epoch
    ///         only the election blocks.
    uint32 public immutable headerInterval;
    /// @notice The Nimiq network id every header must carry.
    uint8 public immutable networkId;

    /// @notice The only account that can submit headers, set header formats and transfer ownership.
    address public owner;
    /// @notice Address nominated to become the new owner; it must call {acceptOwnership}.
    address public pendingOwner;

    /// @notice Global index the next header is stored at, which is also the number of headers
    ///         stored so far.
    uint256 public override nextIndex;
    /// @notice Height of the last stored header; the anchor's height until the first header is
    ///         stored.
    uint32 public override latestHeight;
    /// @notice Timestamp of the last stored header, in milliseconds; the anchor's until the first
    ///         header is stored.
    uint64 public latestTimestamp;
    /// @notice Protocol version of the last stored header; the anchor's version until the first
    ///         header is stored. The next header keeps it, or raises it by one on an election
    ///         block.
    uint16 public latestVersion;
    /// @notice Hash of the last election block: the anchor, or the last election header stored.
    bytes32 public latestElectionHash;

    /// @dev The ring buffer of Merkle nodes, and the height written last into each slot.
    bytes32[WINDOW_SIZE] private _buffer;
    uint32[WINDOW_SIZE] private _heights;

    /// @dev Header format per protocol version; a zero header length means none is set.
    mapping(uint16 => HeaderFormat) private _formats;
    /// @dev Height of the first header of each version after the anchor's.
    mapping(uint16 => uint32) private _versionStarts;

    event OwnerChanged(address indexed oldOwner, address indexed newOwner);
    event OwnershipTransferStarted(address indexed currentOwner, address indexed pendingOwner);

    /// @notice Emitted for every stored header.
    /// @param index     Global index of the write; its slot is `index mod WINDOW_SIZE`.
    /// @param height    The header's block number.
    /// @param blockHash The header's block hash, `blake2b256(header)`.
    /// @param newEntry  The slot's new value, `blake2b256(previous slot value ++ blockHash)`.
    event Submitted(
        uint256 indexed index,
        uint32 indexed height,
        bytes32 blockHash,
        bytes32 newEntry
    );

    /// @notice Emitted when the format of header version `version` is set or corrected.
    event HeaderFormatSet(uint16 indexed version, HeaderFormat format);

    modifier onlyOwner() {
        require(msg.sender == owner, "EvmOracle: caller is not the owner");
        _;
    }

    /// @param _anchorHeader    Content serialization of the anchor election block. Deploy with an
    ///                         anchor at or before the Nimiq bridge account's creation: locks in
    ///                         blocks before the anchor can never be proved. The first header
    ///                         after it has the anchor's version, unless it is an election block.
    /// @param _anchorFormat    The header format of the anchor's version.
    /// @param _genesisBlockNumber The network's genesis block number, its first election block
    ///                         (3,032,010 on testnet). It only checks that the anchor is an
    ///                         election block, and is not stored.
    /// @param _blocksPerEpoch  Nimiq's epoch length (43,200 on mainnet and testnet).
    /// @param _headerInterval  Blocks from one stored header to the next: Nimiq's batch length
    ///                         (60 on mainnet and testnet) to store every macro block, the epoch
    ///                         length to store only election blocks, or any whole number of
    ///                         batches between them that divides the epoch. Only the division is
    ///                         checked here, since the oracle does not know the batch length. An
    ///                         interval that is not a whole number of batches names heights that
    ///                         are not macro blocks, so the oracle never advances, and the relayer
    ///                         refuses to run with it.
    /// @param _networkId       Nimiq network id.
    constructor(
        bytes memory _anchorHeader,
        HeaderFormat memory _anchorFormat,
        uint32 _genesisBlockNumber,
        uint32 _blocksPerEpoch,
        uint32 _headerInterval,
        uint8 _networkId
    ) {
        // The ring buffer and header checks hash with Blake2b. Refuse to deploy where the EIP-152
        // precompile is missing.
        require(Blake2b.selfTest(), "EvmOracle: blake2f unavailable");
        require(_blocksPerEpoch > 0, "EvmOracle: zero epoch length");
        require(_headerInterval > 0, "EvmOracle: zero header interval");
        require(
            _blocksPerEpoch % _headerInterval == 0,
            "EvmOracle: header interval must divide the epoch"
        );

        require(_anchorHeader.length >= PREFIX_LENGTH, "EvmOracle: header too short");
        uint16 version = uint16(bytes2(_wordAt(_anchorHeader, OFF_VERSION)));
        _setHeaderFormat(version, _anchorFormat);
        require(
            _anchorHeader.length == _anchorFormat.headerLength,
            "EvmOracle: wrong header length"
        );
        require(
            uint8(bytes1(_wordAt(_anchorHeader, OFF_NETWORK))) == _networkId,
            "EvmOracle: wrong network"
        );
        uint32 height = uint32(bytes4(_wordAt(_anchorHeader, _anchorFormat.blockNumber)));
        // The anchor's hash becomes the last election hash, which every header up to the next
        // election names as its parent election, and elections are counted from the anchor, so
        // a checkpoint anchor would make every header fail. Election blocks are a multiple of the
        // epoch length after the genesis.
        require(
            height >= _genesisBlockNumber && (height - _genesisBlockNumber) % _blocksPerEpoch == 0,
            "EvmOracle: anchor is not an election block"
        );

        anchorHeight = height;
        blocksPerEpoch = _blocksPerEpoch;
        headerInterval = _headerInterval;
        networkId = _networkId;

        latestHeight = height;
        latestTimestamp = uint64(bytes8(_wordAt(_anchorHeader, _anchorFormat.timestamp)));
        latestVersion = version;
        latestElectionHash = Blake2b.hash(_anchorHeader);

        owner = msg.sender;
        emit OwnerChanged(address(0), msg.sender);
    }

    // ------------------------------------------------------------------------
    // Ownership
    // ------------------------------------------------------------------------

    /// @notice Step 1 of a two-step ownership transfer: nominate `newOwner`.
    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "EvmOracle: zero newOwner");
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    /// @notice Step 2 of a two-step ownership transfer: the nominated owner accepts.
    function acceptOwnership() external {
        require(msg.sender == pendingOwner, "EvmOracle: caller is not pendingOwner");
        emit OwnerChanged(owner, pendingOwner);
        owner = pendingOwner;
        pendingOwner = address(0);
    }

    // ------------------------------------------------------------------------
    // Header formats
    // ------------------------------------------------------------------------

    /// @notice Set the header format of the version after {latestVersion}, before that version
    ///         activates on Nimiq, or correct the format of a version the oracle already has.
    ///         The next version's format can be corrected freely until its first header is stored.
    ///         For the latest version and older ones, the oracle has read headers at the length,
    ///         `blockNumber`, `timestamp` and `parentElectionHash` of the format, so those are
    ///         fixed; `stateRoot` and `historyRoot`, which it never reads, can still be corrected.
    /// @dev A version activates on an election block once enough validators support it, so its
    ///      height is not known in advance. If its first header arrives before its format, the
    ///      oracle rejects it; once the format is set, the same header is accepted and the chain
    ///      continues without a gap.
    function setHeaderFormat(uint16 version, HeaderFormat calldata format) external onlyOwner {
        if (version <= latestVersion) {
            HeaderFormat memory current = _formats[version];
            require(current.headerLength != 0, "EvmOracle: unsupported header version");
            require(
                format.headerLength == current.headerLength &&
                    format.blockNumber == current.blockNumber &&
                    format.timestamp == current.timestamp &&
                    format.parentElectionHash == current.parentElectionHash,
                "EvmOracle: checked fields are fixed"
            );
        } else {
            require(
                uint256(version) == uint256(latestVersion) + 1,
                "EvmOracle: not the next version"
            );
        }
        _setHeaderFormat(version, format);
    }

    /// @dev Field sizes are those of {IOracle.HeaderFormat}: every field lies after the prefix,
    ///      within the header, and apart from the others.
    function _setHeaderFormat(uint16 version, HeaderFormat memory format) private {
        require(format.headerLength > MMR_NODE_LENGTH, "EvmOracle: header format too short");
        uint256[5] memory offsets = [
            uint256(format.blockNumber),
            format.timestamp,
            format.parentElectionHash,
            format.stateRoot,
            format.historyRoot
        ];
        uint256[5] memory sizes = [uint256(4), 8, 32, 32, 32];
        for (uint256 i = 0; i < offsets.length; i++) {
            uint256 end = offsets[i] + sizes[i];
            require(
                offsets[i] >= PREFIX_LENGTH && end <= format.headerLength,
                "EvmOracle: header field out of bounds"
            );
            for (uint256 j = 0; j < i; j++) {
                require(
                    end <= offsets[j] || offsets[j] + sizes[j] <= offsets[i],
                    "EvmOracle: header fields overlap"
                );
            }
        }
        _formats[version] = format;
        emit HeaderFormatSet(version, format);
    }

    /// @dev The 32 bytes of `data` from `offset` on, to read a big-endian field from its start.
    ///      Bytes past the end of `data` are whatever follows it in memory, so only a field that
    ///      ends within `data` may be read this way.
    function _wordAt(bytes memory data, uint256 offset) private pure returns (bytes32 word) {
        assembly {
            word := mload(add(add(data, 32), offset))
        }
    }

    /// @inheritdoc IOracle
    function headerFormat(uint16 version)
        external
        view
        override
        returns (HeaderFormat memory format)
    {
        format = _formats[version];
        require(format.headerLength != 0, "EvmOracle: unsupported header version");
    }

    /// @inheritdoc IOracle
    function versionStart(uint16 version) external view override returns (uint32) {
        return _versionStarts[version];
    }

    // ------------------------------------------------------------------------
    // Header submission
    // ------------------------------------------------------------------------

    /// @notice Store the next macro header (its content serialization).
    function submit(bytes calldata header) external onlyOwner {
        _submit(header);
    }

    /// @notice Store several consecutive macro headers, in order, e.g. a backlog after an outage.
    ///         Atomic: if any header is rejected, none is stored.
    function submitMany(bytes[] calldata headers) external onlyOwner {
        for (uint256 i = 0; i < headers.length; i++) {
            _submit(headers[i]);
        }
    }

    function _submit(bytes calldata header) private {
        require(header.length >= PREFIX_LENGTH, "EvmOracle: header too short");
        uint16 version = uint16(bytes2(header[OFF_VERSION:OFF_VERSION + 2]));

        // The height the header must have is known before reading it, so the version is checked
        // first and no field is read through the format of a version the oracle does not expect.
        // core-rs's rule: the version changes only on an election block, and only by one.
        uint32 height = latestHeight + headerInterval;
        bool isElection = (height - anchorHeight) % blocksPerEpoch == 0;
        require(
            version == latestVersion ||
                (isElection && uint256(version) == uint256(latestVersion) + 1),
            "EvmOracle: version changes only by one, on an election block"
        );

        // The latest version always has a format; the next one may not have it yet.
        HeaderFormat memory format = _formats[version];
        require(format.headerLength != 0, "EvmOracle: unsupported header version");
        require(header.length == format.headerLength, "EvmOracle: wrong header length");
        require(uint8(header[OFF_NETWORK]) == networkId, "EvmOracle: wrong network");

        uint256 at = format.blockNumber;
        require(uint32(bytes4(header[at:at + 4])) == height, "EvmOracle: not the next macro block");

        at = format.timestamp;
        uint64 timestamp = uint64(bytes8(header[at:at + 8]));
        require(timestamp >= latestTimestamp, "EvmOracle: timestamp decreased");

        at = format.parentElectionHash;
        require(
            bytes32(header[at:at + 32]) == latestElectionHash,
            "EvmOracle: wrong parent election hash"
        );

        bytes32 blockHash = Blake2b.hash(header);

        uint256 index = nextIndex;
        uint256 slot = index % WINDOW_SIZE;
        bytes32 newEntry = Blake2b.hash64(_buffer[slot], blockHash);
        _buffer[slot] = newEntry;
        _heights[slot] = height;

        nextIndex = index + 1;
        latestHeight = height;
        latestTimestamp = timestamp;
        if (version != latestVersion) {
            _versionStarts[version] = height;
        }
        latestVersion = version;
        if (isElection) {
            latestElectionHash = blockHash;
        }

        emit Submitted(index, height, blockHash, newEntry);
    }

    // ------------------------------------------------------------------------
    // Outbound forwarder
    // ------------------------------------------------------------------------

    /// @notice Emit `data` tagged with the caller as its source.
    /// @dev Permissionless and stateless: no owner involvement, nothing stored, `data` never
    ///      inspected. The relayer commits every event as the record `source ++ data`; the Nimiq
    ///      bridge accepts only records whose source is its configured contract.
    function forward(bytes calldata data) external override {
        require(data.length <= MAX_FORWARD_DATA_LENGTH, "EvmOracle: forward data too long");
        emit DataForwarded(msg.sender, data);
    }

    // ------------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------------

    /// @notice The current value of the slot global index `index` was written to. Proofs end here:
    ///         for an index whose entry has been overwritten, the proof's ring segment includes
    ///         every hash written to the slot since.
    /// @dev Reverts only for an index that has not been written yet.
    function entryAt(uint256 index) external view override returns (bytes32) {
        require(index < nextIndex, "EvmOracle: index not written yet");
        return _buffer[index % WINDOW_SIZE];
    }

    /// @notice Size of the ring buffer.
    function windowSize() external pure override returns (uint256) {
        return WINDOW_SIZE;
    }

    /// @notice Earliest global index whose entry has not been overwritten yet. The retained window
    ///         is [earliestIndex, nextIndex).
    /// @dev Reverts before the first header is stored, when no index holds an entry.
    function earliestIndex() public view override returns (uint256) {
        require(nextIndex != 0, "EvmOracle: no header stored yet");
        if (nextIndex <= WINDOW_SIZE) {
            return 0;
        }
        return nextIndex - WINDOW_SIZE;
    }

    /// @notice (height, current slot value) for an index still in the window.
    /// @dev Reverts before the first header is stored, and for an index outside
    ///      [earliestIndex, nextIndex).
    function getEntry(uint256 index) external view override returns (uint32 height, bytes32 data) {
        require(index >= earliestIndex(), "EvmOracle: index too old");
        require(index < nextIndex, "EvmOracle: index too large");
        uint256 slot = index % WINDOW_SIZE;
        return (_heights[slot], _buffer[slot]);
    }

    /// @notice The value of the slot written last.
    /// @dev Reverts before the first header is stored.
    function latestData() external view override returns (bytes32) {
        require(nextIndex != 0, "EvmOracle: no header stored yet");
        return _buffer[(nextIndex - 1) % WINDOW_SIZE];
    }

    /// @notice (index, current slot value) for the header at `height`, while it is in the window.
    /// @dev {submit} accepts only the height one header interval above the last, so index `i`
    ///      always holds height `anchorHeight + (i + 1) * headerInterval` and the index is
    ///      computed, not searched. Reverts if no stored header has that height or it has left the
    ///      window.
    function getDataForHeight(uint32 height) external view returns (uint256 index, bytes32 data) {
        require(height > anchorHeight && height <= latestHeight, "EvmOracle: height not found");
        require(
            (height - anchorHeight) % headerInterval == 0,
            "EvmOracle: no header stored at that height"
        );
        index = uint256((height - anchorHeight) / headerInterval) - 1;
        require(index >= earliestIndex(), "EvmOracle: height not found");
        data = _buffer[index % WINDOW_SIZE];
    }
}
