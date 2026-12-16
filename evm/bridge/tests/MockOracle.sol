// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;
import "@nimiq/evm-oracle/contracts/1_IOracle.sol";
import "@nimiq/blake2b/contracts/Blake2b.sol";

/// @dev Test oracle with EvmOracle's ring rule but no header checks: `push` writes a block hash to
///      the next global index as `buffer[i mod n] = blake2b256(buffer[i mod n] ++ blockHash)`. The
///      window is settable so tests can rotate the buffer with a few writes, and header formats
///      and version starts are set freely.
contract MockOracle is IOracle {
    uint256 public window = 1024;
    mapping(uint256 => bytes32) private _buffer;
    mapping(uint16 => HeaderFormat) private _formats;
    mapping(uint16 => uint32) private _versionStarts;
    uint256 private _nextIndex;
    bytes32 private _latestData;

    event Pushed(uint256 index, bytes32 blockHash, bytes32 newEntry);

    function setWindow(uint256 newWindow) external {
        require(_nextIndex == 0 && newWindow > 0, "MockOracle: window is fixed once written");
        window = newWindow;
    }

    function setHeaderFormat(uint16 version, HeaderFormat calldata format) external {
        _formats[version] = format;
    }

    function setVersionStart(uint16 version, uint32 height) external {
        _versionStarts[version] = height;
    }

    function push(bytes32 blockHash) public returns (uint256 index) {
        index = _nextIndex++;
        uint256 slot = index % window;
        bytes32 newEntry = Blake2b.hash64(_buffer[slot], blockHash);
        _buffer[slot] = newEntry;
        _latestData = newEntry;
        emit Pushed(index, blockHash, newEntry);
    }

    function pushMany(bytes32[] calldata blockHashes) external {
        for (uint256 i = 0; i < blockHashes.length; i++) {
            push(blockHashes[i]);
        }
    }

    function entryAt(uint256 index) external view override returns (bytes32) {
        require(index < _nextIndex, "MockOracle: index not written yet");
        return _buffer[index % window];
    }

    function headerFormat(uint16 version) external view override returns (HeaderFormat memory format) {
        format = _formats[version];
        require(format.headerLength != 0, "MockOracle: unsupported header version");
    }

    function versionStart(uint16 version) external view override returns (uint32) {
        return _versionStarts[version];
    }

    function getEntry(uint256 index) external view override returns (uint32 height, bytes32 data) {
        require(index < _nextIndex, "MockOracle: index not written yet");
        return (uint32(index), _buffer[index % window]);
    }

    function nextIndex() external view override returns (uint256) {
        return _nextIndex;
    }

    function earliestIndex() external view override returns (uint256) {
        require(_nextIndex != 0, "MockOracle: no header stored yet");
        return _nextIndex > window ? _nextIndex - window : 0;
    }

    function windowSize() external view override returns (uint256) {
        return window;
    }

    function latestData() external view override returns (bytes32) {
        require(_nextIndex != 0, "MockOracle: no header stored yet");
        return _latestData;
    }

    function latestHeight() external view override returns (uint32) {
        return uint32(_nextIndex);
    }

    // Mirrors EvmOracle.forward: emits the data tagged with the caller as its source.
    function forward(bytes calldata data) external override {
        emit DataForwarded(msg.sender, data);
    }
}
