// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import "./1_ILockParser.sol";
import "@nimiq/evm-oracle/contracts/1_IOracle.sol";
import "./2_NimiqUtils.sol";
import "./4_MmrVerifier.sol";
import "@nimiq/blake2b/contracts/Blake2b.sol";


/// @notice wNIM, minted for locks on Nimiq and burned for releases there. Holders can approve a
///         spender by signature (ERC-2612 `permit`), so a relay can move wNIM for an account that
///         holds no gas. Permits and the mint and burn authorizations share one EIP-712 domain,
///         named "Nimiq Bridge" and not after the token: read it from `eip712Domain()`.
contract EvmBridge is ERC20, ERC20Permit, Ownable2Step {

    /// @notice A lock was minted: `nonce` is now the destination's last consumed nonce, `leaf` is
    ///         the lock's history-tree leaf, by which its mint can be looked up, and `amount` is
    ///         the wNIM minted.
    event Minted(address indexed destination, uint64 nonce, bytes32 indexed leaf, uint256 amount);
    // `chain_id` is `block.chainid`; Nimiq rejects releases whose chain id != its source_chain_id.
    event TokensBurned(bytes20 indexed to, uint256 nimiq_nonce, uint256 amount, uint256 chain_id);
    event OracleSet(address indexed oracle);
    event NimiqBridgeAddressSet(address indexed nimiqBridgeAddress);
    event NimiqNetworkIdSet(uint8 nimiqNetworkId);
    event LockParserSet(uint16 indexed version, address parser);

    // Address of the Oracle contract
    address public oracle;

    // Nimiq lock/bridge account (20 raw bytes) that deposits must be sent to. A minted transaction
    // is only honored if its Nimiq recipient equals this address, so that arbitrary transactions
    // committed in the oracle's history root cannot be minted without an actual bridge deposit.
    address public nimiqBridgeAddress;

    // Nimiq network id deposits must originate from. Nimiq addresses are identical across networks,
    // so without this check an oracle owner honestly following the wrong Nimiq network (e.g. a
    // misconfigured relayer attesting testnet roots) could mint wNIM from deposits on another chain.
    // Mirrors the chain-id check the Nimiq side performs for releases.
    uint8 public nimiqNetworkId;

    /// @notice The lock parser of each Nimiq protocol version, set by the owner. A lock is read
    ///         with the parser of the version its history record was written under
    ///         ({lockParserFor}), and a version without one mints nothing.
    mapping(uint16 => address) public lockParsers;

    /// @notice The last mint nonce each destination has consumed. A lock must carry exactly the
    ///         next one. It is the bridge's own counter, apart from the permits' `nonces`, so a
    ///         permit never consumes a pending lock's nonce.
    mapping(address => uint64) public mintNonces;

    /// @notice EIP-712 type of the authorization a destination signs for `mintWithSignature`.
    bytes32 public constant MINT_AUTHORIZATION_TYPEHASH = keccak256("MintAuthorization(bytes32 leaf)");

    /// @notice EIP-712 type of the authorization a holder signs for `burnWithAuthorization`. `nonce`
    ///         is the holder's next one in `nonces`, which permits share.
    bytes32 public constant BURN_AUTHORIZATION_TYPEHASH = keccak256(
        "BurnAuthorization(address from,bytes20 target,uint256 nimiqNonce,uint256 amount,uint256 nonce,uint256 deadline)"
    );

    /// @dev The most a Nimiq transaction carries, in luna: core-rs's `Coin::MAX_SAFE_VALUE`. A burn
    ///      of more could never be released.
    uint256 internal constant MAX_LUNA = 2**53 - 1;

    constructor() ERC20("WrappedNIM", "wNIM") ERC20Permit("Nimiq Bridge") Ownable(msg.sender) {
        // Fail deployment on chains without the EIP-152 precompile rather than ship a bridge that
        // can never verify a proof.
        require(Blake2b.selfTest(), "blake2f unavailable");
    }

    /// @notice wNIM has NIM's 5 decimals, so its base unit is the luna: a lock mints its value and
    ///         a burn releases its amount, unconverted, and every balance can be burned in full.
    function decimals() public pure override returns (uint8) {
        return 5;
    }

    /**
     * @dev Set the Oracle contract address (only callable by owner)
     */
    function setOracle(address _oracle) external onlyOwner {
        oracle = _oracle;
        emit OracleSet(_oracle);
    }

    /**
     * @dev Set the Nimiq bridge/lock account that deposits must target (only callable by owner).
     * @param _nimiqBridgeAddress 20-byte Nimiq address, packed into the low 20 bytes of an address.
     */
    function setNimiqBridgeAddress(address _nimiqBridgeAddress) external onlyOwner {
        nimiqBridgeAddress = _nimiqBridgeAddress;
        emit NimiqBridgeAddressSet(_nimiqBridgeAddress);
    }

    /**
     * @dev Set the Nimiq network id deposits must originate from (only callable by owner).
     * @param _nimiqNetworkId Nimiq network id byte; must be non-zero (zero means unconfigured,
     * and mint fails closed until it is set).
     */
    function setNimiqNetworkId(uint8 _nimiqNetworkId) external onlyOwner {
        require(_nimiqNetworkId != 0, "Invalid network id");
        nimiqNetworkId = _nimiqNetworkId;
        emit NimiqNetworkIdSet(_nimiqNetworkId);
    }


    /**
     * @dev Set the parser of locks written under Nimiq protocol `version`, or remove it with the
     * zero address (only callable by owner). An upgrade that keeps the history-record encoding
     * takes the same parser again; one that changes it needs a new one. Until a version has a
     * parser, its locks wait.
     */
    function setLockParser(uint16 version, address parser) external onlyOwner {
        require(parser == address(0) || parser.code.length > 0, "Lock parser is not a contract");
        lockParsers[version] = parser;
        emit LockParserSet(version, parser);
    }

     /**
     * @dev Burn the caller's wNIM and forward the burn data through the oracle
     * @param target NIMIQ address as a 20-byte array. The Nimiq bridge sends the release and the
     *               target signs it, so neither the bridge itself nor the zero address, which no
     *               key signs for, can ever be paid.
     * @param nimiq_nonce The target's next release nonce on Nimiq. Only its range is checked here:
     *                    a release carries a nonce from 1 to 2^64 - 1, so a burn with any other
     *                    could never be released.
     * @param amount Amount to burn, in luna
     */
    function burn(bytes memory target, uint256 nimiq_nonce, uint256 amount) external {
        require(target.length == 20, "Target must be 20 bytes");
        _burnAndForward(msg.sender, bytes20(target), nimiq_nonce, amount);
    }

    /**
     * @notice Burn `from`'s wNIM with its EIP-712 `BurnAuthorization`, submitted by anyone.
     * @dev The release nonce cannot keep an authorization from being used twice, since only Nimiq
     *      checks it, so each one consumes a nonce of `from`. Until its deadline, an authorization
     *      that was not submitted still can be: a burn to the same target made in the meantime
     *      would share its release nonce, and only one of the two could be released. Consuming the
     *      nonce, with a permit of zero for example, cancels it.
     * @param from        The holder whose wNIM is burned
     * @param target      The Nimiq address to release to, as in `burn`
     * @param nimiq_nonce The target's next release nonce on Nimiq, as in `burn`
     * @param amount      Amount to burn, in luna
     * @param deadline    The last block timestamp at which the authorization is valid
     * @param signature   An ECDSA signature by `from`, or one its contract accepts under EIP-1271.
     *                    An EOA whose code is delegated (EIP-7702) signs with ECDSA.
     */
    function burnWithAuthorization(
        address from,
        bytes20 target,
        uint256 nimiq_nonce,
        uint256 amount,
        uint256 deadline,
        bytes calldata signature
    ) external {
        require(block.timestamp <= deadline, "Burn authorization expired");
        bytes32 digest = _hashTypedDataV4(
            keccak256(
                abi.encode(BURN_AUTHORIZATION_TYPEHASH, from, target, nimiq_nonce, amount, _useNonce(from), deadline)
            )
        );
        require(_isAuthorized(from, digest, signature), "Invalid burn authorization");
        _burnAndForward(from, target, nimiq_nonce, amount);
    }

    /// @dev Burns `from`'s wNIM and forwards the burn data through the oracle. The caller has
    ///      checked that `from` consents.
    function _burnAndForward(address from, bytes20 target, uint256 nimiq_nonce, uint256 amount) internal {
        address nimiqBridge = nimiqBridgeAddress;
        require(oracle != address(0), "Oracle not set");
        require(nimiqBridge != address(0), "Nimiq Bridge address not set");
        require(
            target != bytes20(nimiqBridge) && target != bytes20(0),
            "Nimiq cannot release to this target"
        );
        require(nimiq_nonce > 0 && nimiq_nonce <= type(uint64).max, "Nonce must be a positive u64");
        require(amount > 0, "Amount must be positive");
        require(amount <= MAX_LUNA, "Amount exceeds a Nimiq transaction");
        _burn(from, amount);
        // The forwarded data (136 bytes): target ++ nonce ++ amount ++ chain id ++ Nimiq bridge.
        // The oracle tags it with this contract's address, and the relayer commits
        // `source ++ data` (156 bytes) for Nimiq to verify. The chain id lets Nimiq
        // check the source chain; the Nimiq bridge address restricts the release to the
        // bridge account this deployment is wired to.
        bytes memory data = abi.encodePacked(
            target,
            nimiq_nonce,
            amount,
            block.chainid,
            bytes20(nimiqBridge)
        );
        IOracle(oracle).forward(data);
        // Kept for wallets and explorers; the relayer only reads the oracle's DataForwarded.
        emit TokensBurned(target, nimiq_nonce, amount, block.chainid);
    }

    /**
     * @notice Mint a lock, called by the lock's destination.
     * @param historicTx The lock's historic transaction, as serialized in the history tree
     * @param mmrProof   Its history-tree proof against `header`'s history root
     * @param header     The content serialization of a macro header of the lock's epoch, at or
     *                   after the lock's block
     * @param index      The oracle index the header's block hash was written at
     * @param ring       The slot's value before `index`, then every block hash written to the slot
     *                   since, in order
     */
    function mint(
        bytes calldata historicTx,
        MmrVerifier.MmrProof calldata mmrProof,
        bytes calldata header,
        uint256 index,
        bytes32[] calldata ring
    ) external {
        (NimiqUtils.Lock memory lock, bytes32 leaf) = _verifyLock(historicTx, mmrProof, header, index, ring);
        require(msg.sender == lock.destination, "Caller is not the destination");
        _mintLock(lock, leaf);
    }

    /**
     * @notice Mint a lock with the destination's EIP-712 `MintAuthorization(leaf)`, submitted by
     *         anyone. The tokens always go to the destination.
     * @param signature An ECDSA signature by the destination, or one its contract accepts under
     *                  EIP-1271. An EOA whose code is delegated (EIP-7702) signs with ECDSA.
     */
    function mintWithSignature(
        bytes calldata historicTx,
        MmrVerifier.MmrProof calldata mmrProof,
        bytes calldata header,
        uint256 index,
        bytes32[] calldata ring,
        bytes calldata signature
    ) external {
        (NimiqUtils.Lock memory lock, bytes32 leaf) = _verifyLock(historicTx, mmrProof, header, index, ring);
        require(_isAuthorized(lock.destination, mintAuthorizationDigest(leaf), signature), "Invalid mint authorization");
        _mintLock(lock, leaf);
    }

    /// @notice The parser of the locks that a header of protocol `version` at `height` commits.
    ///         They were written under the version of the epoch the header's history covers: the
    ///         header's own, except on the election block that activated it, which closes an epoch
    ///         that ran under the previous version. Macro blocks hold no transactions, so every
    ///         lock that block commits is from that epoch.
    /// @dev Reverts if that version has no parser.
    function lockParserFor(uint16 version, uint32 height) public view returns (address parser) {
        uint32 start = IOracle(oracle).versionStart(version);
        if (start != 0 && start == height) {
            version -= 1;
        }
        parser = lockParsers[version];
        require(parser != address(0), "No lock parser for the protocol version");
    }

    /// @notice The EIP-712 digest the destination signs to authorize minting the lock with `leaf`.
    function mintAuthorizationDigest(bytes32 leaf) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(MINT_AUTHORIZATION_TYPEHASH, leaf)));
    }

    /// @dev Whether `signature` is `account`'s over `digest`: an ECDSA signature by it, or one it
    ///      accepts under EIP-1271. ECDSA is tried first because an EOA that delegated its code
    ///      (EIP-7702) has code but need not implement EIP-1271.
    function _isAuthorized(address account, bytes32 digest, bytes calldata signature) internal view returns (bool) {
        (address signer, ECDSA.RecoverError err, ) = ECDSA.tryRecover(digest, signature);
        return
            (err == ECDSA.RecoverError.NoError && signer == account) ||
            SignatureChecker.isValidERC1271SignatureNow(account, digest, signature);
    }

    /// @dev Proves the lock is committed by a header the oracle holds, parses it, and checks that
    ///      it was sent to the Nimiq bridge on the configured network and names this deployment.
    function _verifyLock(
        bytes calldata historicTx,
        MmrVerifier.MmrProof calldata mmrProof,
        bytes calldata header,
        uint256 index,
        bytes32[] calldata ring
    ) internal view returns (NimiqUtils.Lock memory lock, bytes32 leaf) {
        require(oracle != address(0), "Oracle not set");
        require(nimiqBridgeAddress != address(0), "Nimiq Bridge address not set");
        require(nimiqNetworkId != 0, "Network id not set");

        // 1–2. The leaf is committed by a header the oracle holds.
        leaf = MmrVerifier.leafHash(historicTx);
        (uint16 version, uint8 headerNetworkId, uint32 height) = _proveHeader(leaf, mmrProof, header, index, ring);

        // 3. The leaf is a lock, read with the parser of the version its record was written under,
        //    to the Nimiq bridge and not from it, on the configured network, naming this
        //    deployment. The parser checks the recipient and sender too; checking them here keeps
        //    a faulty parser from minting a transfer that locked nothing.
        lock = ILockParser(lockParserFor(version, height)).parseLock(historicTx, bytes20(nimiqBridgeAddress));
        require(lock.recipient == bytes20(nimiqBridgeAddress), "Recipient is not the bridge");
        require(lock.sender != bytes20(nimiqBridgeAddress), "Sender is the bridge");
        require(
            lock.networkId == nimiqNetworkId &&
                lock.historicNetworkId == nimiqNetworkId &&
                headerNetworkId == nimiqNetworkId,
            "Wrong Nimiq network"
        );
        require(lock.evmChainId == block.chainid, "Lock names another chain");
        require(lock.evmBridge == address(this), "Lock names another bridge");
    }

    /// @dev Proves that `leaf` is committed by `header`, and `header` by the oracle's slot of
    ///      `index`. Returns the header's version, network id and height.
    function _proveHeader(
        bytes32 leaf,
        MmrVerifier.MmrProof calldata mmrProof,
        bytes calldata header,
        uint256 index,
        bytes32[] calldata ring
    ) internal view returns (uint16 version, uint8 networkId, uint32 height) {
        bytes memory h = header; // read three times, so copied from calldata once

        // 1. History tree: the leaf folds to the header's history root, read with the oracle's
        //    format for the header's version. headerFields requires the format's exact length,
        //    which the oracle keeps above 72 bytes, so neither a 64-byte ring node nor a 72-byte
        //    MMR node can pose as a header.
        version = NimiqUtils.headerVersion(h);
        bytes32 historyRoot;
        (networkId, height, historyRoot) = NimiqUtils.headerFields(h, IOracle(oracle).headerFormat(version));
        require(MmrVerifier.rootFromLeafHash(leaf, mmrProof) == historyRoot, "History proof does not match the header");

        // 2. Ring: the header's block hash folds to the oracle's current slot value. The oracle
        //    checked the header's version and links when it stored the hash.
        require(ring.length > 0, "Empty ring proof");
        bytes32 acc = Blake2b.hash64(ring[0], Blake2b.hash(h));
        for (uint256 i = 1; i < ring.length; i++) {
            acc = Blake2b.hash64(acc, ring[i]);
        }
        require(acc == IOracle(oracle).entryAt(index), "Header is not in the oracle");
    }

    /// @dev Consumes the lock's nonce and mints its value to the destination.
    function _mintLock(NimiqUtils.Lock memory lock, bytes32 leaf) internal {
        require(lock.nonce == mintNonces[lock.destination] + 1, "Wrong nonce");
        mintNonces[lock.destination] = lock.nonce;
        _mint(lock.destination, lock.value);
        emit Minted(lock.destination, lock.nonce, leaf, lock.value);
    }

}
