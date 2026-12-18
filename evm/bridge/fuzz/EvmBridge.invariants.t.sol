// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "./Vectors.sol";
import "../contracts/1_EvmBridge.sol";
import "../contracts/5_LockParser.sol";
import "../tests/MockOracle.sol";

/// @notice Drives the real EvmBridge, lock parser and verifiers with locks as Nimiq and the oracle
///         serve them: each lock is a historic transaction alone in a history tree, whose root is
///         its leaf, committed by a header the oracle holds. Locks are submitted with `mint` or
///         with a signature, by the destination or another account, with the destination's next
///         nonce, an old one or one ahead, and submitted again later. Faulty locks carry one fault
///         each, in the transaction or its header, that keeps them from minting, and are submitted
///         as their destination would. wNIM is burned and moved between accounts, by their own
///         transfers and by permits another account spends. After each call
///         the handler records whether it behaved: a lock mints exactly when it has no fault,
///         carries its destination's next nonce and comes from the destination, by its call or its
///         signature, and then moves the supply, the balance and the nonce by that lock alone; a
///         burn or a transfer moves the balances by its amount, and a permit or burn no mint nonce.
contract BridgeHandler is Test {
    uint8 internal constant NETWORK = 5;
    uint8 internal constant OTHER_NETWORK = 6;
    uint16 internal constant VERSION = 3;
    uint256 internal constant MAX_LUNA = 2 ** 53 - 1;
    bytes20 internal constant SENDER = bytes20(uint160(0x5e4de2));
    bytes20 internal constant OTHER_BRIDGE = bytes20(uint160(0xb41d9e));

    /// @dev What keeps a lock from minting on this bridge, if anything.
    enum Fault {
        None,
        OtherEvmChain,
        OtherEvmBridge,
        OtherTransactionNetwork,
        OtherHistoricNetwork,
        OtherHeaderNetwork,
        OtherRecipient,
        RecipientNotABridge,
        NotATransaction,
        Failed,
        Flags,
        SenderIsTheBridge,
        HeaderNotHeld,
        HistoryWithoutTheLock
    }

    /// @dev The fields of a historic transaction that a fault changes. `data` and `result` are the
    ///      tags of HistoricTransactionData and ExecutedTransaction: 0 for Basic and Ok.
    struct Fields {
        uint8 historicNetwork;
        uint8 data;
        uint8 result;
        bytes20 sender;
        bytes20 recipient;
        uint8 recipientType;
        uint64 evmChainId;
        address evmBridge;
        uint8 network;
        uint8 flags;
    }

    EvmBridge internal immutable bridge;
    MockOracle internal immutable oracle;
    bytes20 internal immutable nimiqBridge;
    IOracle.HeaderFormat internal format;

    uint256[] internal keys;
    address[] public actors;

    /// @dev A lock made so far: its historic transaction, the header that commits it, the oracle
    ///      index of that header, and its fault.
    struct Made {
        bytes historicTx;
        bytes header;
        uint256 index;
        address destination;
        uint64 nonce;
        uint64 value;
        Fault fault;
    }

    Made[] internal made;
    uint32 internal height = 3_464_070;

    /// @notice wNIM the handler minted and burned.
    uint256 public minted;
    uint256 public burned;
    /// @notice Mints per destination, and per lock.
    mapping(address => uint64) public mints;
    mapping(bytes32 => uint256) public timesMinted;
    /// @notice Locks minted more than once.
    uint256 public mintedTwice;
    /// @notice The first call that misbehaved, or empty.
    string public violation;

    constructor(EvmBridge _bridge, MockOracle _oracle, bytes20 _nimiqBridge, IOracle.HeaderFormat memory _format) {
        bridge = _bridge;
        oracle = _oracle;
        nimiqBridge = _nimiqBridge;
        format = _format;
        for (uint256 i = 1; i <= 4; i++) {
            keys.push(0xb41d6e00 + i);
            actors.push(vm.addr(keys[i - 1]));
        }
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    /// @notice Makes a lock to an actor with its next nonce, the one before or the one after, and
    ///         submits it.
    function lock(uint256 actor, uint256 value, uint256 nonceChoice, uint256 how) external {
        address destination = actors[actor % actors.length];
        uint64 next = bridge.mintNonces(destination) + 1;
        uint64 nonce = next;
        if (nonceChoice % 4 == 2) nonce = next > 1 ? next - 1 : next + 1;
        if (nonceChoice % 4 == 3) nonce = next + 1;
        made.push(_make(destination, nonce, uint64(bound(value, 0, MAX_LUNA)), Fault.None));
        _submit(made.length - 1, how);
    }

    /// @notice Makes a lock to an actor with its next nonce but one fault, and submits it as its
    ///         destination would: with `mint` or with its signature.
    function faulty(uint256 actor, uint256 value, uint256 fault, bool signed) external {
        address destination = actors[actor % actors.length];
        Fault f = Fault(1 + fault % uint256(type(Fault).max));
        uint64 nonce = bridge.mintNonces(destination) + 1;
        made.push(_make(destination, nonce, uint64(bound(value, 0, MAX_LUNA)), f));
        _submitAs(made.length - 1, destination, signed, true);
    }

    /// @notice Submits a lock made before again.
    function resubmit(uint256 which, uint256 how) external {
        if (made.length > 0) _submit(which % made.length, how);
    }

    /// @notice An actor burns part of its wNIM, itself or with an authorization another submits.
    function burn(uint256 actor, uint256 amount, uint256 nimiqNonce, bytes20 target, bool signed) external {
        address from = actors[actor % actors.length];
        uint256 balance = bridge.balanceOf(from);
        if (balance == 0) return;
        amount = bound(amount, 1, balance < MAX_LUNA ? balance : MAX_LUNA);
        nimiqNonce = bound(nimiqNonce, 1, type(uint64).max);
        if (target == bytes20(0) || target == nimiqBridge) target = SENDER;
        uint256 supply = bridge.totalSupply();
        uint64 mintNonce = bridge.mintNonces(from);
        if (_sendBurn(actor % actors.length, target, nimiqNonce, amount, signed)) {
            burned += amount;
            _require(
                bridge.totalSupply() == supply - amount && bridge.balanceOf(from) == balance - amount,
                "a burn moved the supply or the balance by something else than its amount"
            );
            _require(bridge.mintNonces(from) == mintNonce, "a burn moved a mint nonce");
        } else {
            _violate("a burn within the balance reverted");
        }
    }

    /// @dev Burns `amount` of actor `i`'s wNIM: by its own call or, if `signed`, with its
    ///      authorization, which the next actor submits twice and which must burn only once.
    function _sendBurn(uint256 i, bytes20 target, uint256 nimiqNonce, uint256 amount, bool signed)
        internal
        returns (bool ok)
    {
        address from = actors[i];
        if (!signed) {
            vm.prank(from);
            try bridge.burn(abi.encodePacked(target), nimiqNonce, amount) {
                ok = true;
            } catch {}
            return ok;
        }
        bytes32 burnHash = keccak256(
            abi.encode(
                bridge.BURN_AUTHORIZATION_TYPEHASH(),
                from,
                target,
                nimiqNonce,
                amount,
                bridge.nonces(from),
                block.timestamp
            )
        );
        bytes memory signature =
            _sign(keys[i], keccak256(abi.encodePacked(hex"1901", bridge.DOMAIN_SEPARATOR(), burnHash)));
        vm.startPrank(actors[(i + 1) % actors.length]);
        try bridge.burnWithAuthorization(from, target, nimiqNonce, amount, block.timestamp, signature) {
            ok = true;
        } catch {}
        try bridge.burnWithAuthorization(from, target, nimiqNonce, amount, block.timestamp, signature) {
            _violate("a burn authorization burned twice");
        } catch {}
        vm.stopPrank();
    }

    /// @notice An actor moves wNIM to another, or to itself.
    function transfer(uint256 from, uint256 to, uint256 amount) external {
        address a = actors[from % actors.length];
        address b = actors[to % actors.length];
        uint256 balanceA = bridge.balanceOf(a);
        uint256 balanceB = bridge.balanceOf(b);
        amount = bound(amount, 0, balanceA);
        vm.prank(a);
        try bridge.transfer(b, amount) returns (bool moved) {
            bool balanced = a == b
                ? bridge.balanceOf(a) == balanceA
                : bridge.balanceOf(a) == balanceA - amount && bridge.balanceOf(b) == balanceB + amount;
            _require(moved && balanced, "a transfer moved the balances by something else than its amount");
        } catch {
            _violate("a transfer within the balance reverted");
        }
    }

    /// @notice An actor signs a permit for a spender, who submits it and moves exactly that wNIM to
    ///         another actor or back.
    function permitAndTransfer(uint256 from, uint256 to, uint256 by, uint256 amount) external {
        address a = actors[from % actors.length];
        address b = actors[to % actors.length];
        address spender = actors[by % actors.length];
        uint256 balanceA = bridge.balanceOf(a);
        uint256 balanceB = bridge.balanceOf(b);
        uint64 mintNonce = bridge.mintNonces(a);
        amount = bound(amount, 0, balanceA);
        if (!_permit(keys[from % keys.length], a, spender, amount)) return;
        vm.prank(spender);
        try bridge.transferFrom(a, b, amount) returns (bool moved) {
            bool balanced = a == b
                ? bridge.balanceOf(a) == balanceA
                : bridge.balanceOf(a) == balanceA - amount && bridge.balanceOf(b) == balanceB + amount;
            _require(
                moved && balanced && bridge.allowance(a, spender) == 0,
                "a permitted transfer moved the balances or left an allowance by something else than its amount"
            );
        } catch {
            _violate("a permitted transfer within the balance reverted");
        }
        _require(bridge.mintNonces(a) == mintNonce, "a permit moved a mint nonce");
    }

    /// @dev `spender` submits a permit of `amount` by `owner`, signed with `key`; returns whether it
    ///      was accepted.
    function _permit(uint256 key, address owner, address spender, uint256 amount) internal returns (bool ok) {
        bytes32 permitHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                owner,
                spender,
                amount,
                bridge.nonces(owner),
                block.timestamp
            )
        );
        bytes32 digest = keccak256(abi.encodePacked(hex"1901", bridge.DOMAIN_SEPARATOR(), permitHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        vm.prank(spender);
        try bridge.permit(owner, spender, amount, block.timestamp, v, r, s) {
            ok = true;
        } catch {
            _violate("a permit its owner signed reverted");
        }
    }

    /// @dev Submits lock `i` with `mint` or `mintWithSignature`, as `how` picks, by any actor and,
    ///      signed, with the destination's key or another actor's.
    function _submit(uint256 i, uint256 how) internal {
        _submitAs(i, actors[(how >> 8) % actors.length], how % 3 != 0, how % 3 == 1);
    }

    /// @dev Submits lock `i` from `caller`, with `mintWithSignature` if `signed` and otherwise with
    ///      `mint`, signed with the destination's key if `ownKey` and otherwise another's.
    function _submitAs(uint256 i, address caller, bool signed, bool ownKey) internal {
        Made storage m = made[i];
        bytes32 leaf = MmrVerifier.leafHash(m.historicTx);
        uint256 supply = bridge.totalSupply();
        uint64 before = bridge.mintNonces(m.destination);
        uint256 balance = bridge.balanceOf(m.destination);
        bool ok = _send(m, leaf, caller, signed, ownKey);
        bool authorized = signed ? ownKey : caller == m.destination;
        bool expected = m.fault == Fault.None && authorized && m.nonce == before + 1;
        _account(m, leaf, ok, expected, supply, before, balance);
    }

    /// @dev Sends lock `m` to the bridge as `_submitAs` describes; returns whether it minted.
    function _send(Made storage m, bytes32 leaf, address caller, bool signed, bool ownKey)
        internal
        returns (bool ok)
    {
        // The history tree is the lock alone, and the header's slot held nothing before it: the
        // oracle's window is larger than any run.
        MmrVerifier.MmrProof memory proof = MmrVerifier.MmrProof(1, 0, new bytes32[](0));
        bytes32[] memory ring = new bytes32[](1);
        if (!signed) {
            vm.prank(caller);
            try bridge.mint(m.historicTx, proof, m.header, m.index, ring) {
                ok = true;
            } catch {}
            return ok;
        }
        bytes memory signature = _sign(_keyOf(m.destination, ownKey), bridge.mintAuthorizationDigest(leaf));
        vm.prank(caller);
        try bridge.mintWithSignature(m.historicTx, proof, m.header, m.index, ring, signature) {
            ok = true;
        } catch {}
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev Records the outcome of sending lock `m`, which should have minted if `expected`, from
    ///      the supply, the destination's last nonce and its balance before.
    function _account(
        Made storage m,
        bytes32 leaf,
        bool ok,
        bool expected,
        uint256 supply,
        uint64 before,
        uint256 balance
    ) internal {
        if (ok != expected) {
            if (!ok) {
                _violate("a lock with its destination's next nonce and authorization did not mint");
            } else if (m.fault != Fault.None) {
                _violate(string.concat("a lock with ", _describe(m.fault), " minted"));
            } else {
                _violate("a lock minted out of turn or without its destination's call or signature");
            }
        }
        if (ok) {
            minted += m.value;
            mints[m.destination]++;
            if (++timesMinted[leaf] == 2) mintedTwice++;
            _require(
                bridge.totalSupply() == supply + m.value && bridge.balanceOf(m.destination) == balance + m.value
                    && bridge.mintNonces(m.destination) == m.nonce,
                "a mint moved the supply, the balance or the nonce by something else than its lock"
            );
        } else {
            _require(
                bridge.totalSupply() == supply && bridge.balanceOf(m.destination) == balance
                    && bridge.mintNonces(m.destination) == before,
                "a refused mint moved the supply, a balance or a nonce"
            );
        }
    }

    /// @dev `fault`, for the violation it causes if its lock mints.
    function _describe(Fault fault) internal pure returns (string memory) {
        string[14] memory faults = [
            string("no fault"),
            "another EVM chain",
            "another EVM bridge",
            "another network in the transaction",
            "another network in the history record",
            "a header of another network",
            "another recipient",
            "a recipient that is not a bridge",
            "a record that is not a transaction",
            "a failed transaction",
            "flags",
            "the bridge as sender",
            "a header the oracle does not hold",
            "a header whose history does not hold it"
        ];
        return faults[uint256(fault)];
    }

    /// @dev The key of `destination`, or with `own` false another actor's.
    function _keyOf(address destination, bool own) internal view returns (uint256) {
        for (uint256 i = 0; i < actors.length; i++) {
            if (actors[i] == destination) return keys[own ? i : (i + 1) % keys.length];
        }
        revert("not an actor");
    }

    /// @dev A lock in the next block, alone in its history tree, and the header the oracle holds
    ///      for that tree, both with `fault`.
    function _make(address destination, uint64 nonce, uint64 value, Fault fault)
        internal
        returns (Made memory m)
    {
        height += 60;
        m.destination = destination;
        m.nonce = nonce;
        m.value = value;
        m.fault = fault;
        m.historicTx = _historicTx(destination, nonce, value, fault);
        bytes32 root = MmrVerifier.leafHash(m.historicTx);
        if (fault == Fault.HistoryWithoutTheLock) root = keccak256(abi.encode(root));
        m.header = new bytes(format.headerLength);
        m.header[0] = bytes1(fault == Fault.OtherHeaderNetwork ? OTHER_NETWORK : NETWORK);
        m.header[1] = bytes1(uint8(VERSION >> 8));
        m.header[2] = bytes1(uint8(VERSION));
        _put(m.header, format.blockNumber, abi.encodePacked(height));
        _put(m.header, format.historyRoot, abi.encodePacked(root));
        m.index = oracle.push(Blake2b.hash(m.header));
        // A header changed after the oracle stored its hash, so the oracle holds no such header.
        if (fault == Fault.HeaderNotHeld) m.header[format.timestamp] ^= 0x01;
    }

    /// @dev The historic transaction of a lock in block `height`, with `fault`. Its fields:
    ///      network, block number and time, Basic(Ok(Extended transaction)): sender and its type
    ///      and data, the bridge as Bridge-type recipient with the 56-byte lock data, value, fee,
    ///      validity start height, network, flags, and an empty proof.
    function _historicTx(address destination, uint64 nonce, uint64 value, Fault fault)
        internal
        view
        returns (bytes memory)
    {
        Fields memory f = Fields({
            historicNetwork: NETWORK,
            data: 0,
            result: 0,
            sender: SENDER,
            recipient: nimiqBridge,
            recipientType: 5,
            evmChainId: uint64(block.chainid),
            evmBridge: address(bridge),
            network: NETWORK,
            flags: 0
        });
        if (fault == Fault.OtherEvmChain) f.evmChainId++;
        else if (fault == Fault.OtherEvmBridge) f.evmBridge = address(this);
        else if (fault == Fault.OtherTransactionNetwork) f.network = OTHER_NETWORK;
        else if (fault == Fault.OtherHistoricNetwork) f.historicNetwork = OTHER_NETWORK;
        else if (fault == Fault.OtherRecipient) f.recipient = OTHER_BRIDGE;
        else if (fault == Fault.RecipientNotABridge) f.recipientType = 0;
        else if (fault == Fault.NotATransaction) f.data = 1;
        else if (fault == Fault.Failed) f.result = 1;
        else if (fault == Fault.Flags) f.flags = 1;
        else if (fault == Fault.SenderIsTheBridge) f.sender = nimiqBridge;
        return bytes.concat(
            abi.encodePacked(f.historicNetwork, _leb128(height), _leb128(uint256(height) * 1000)),
            abi.encodePacked(f.data, f.result, uint8(1)),
            abi.encodePacked(f.sender, uint8(0), uint8(0), f.recipient, f.recipientType, uint8(56)),
            abi.encodePacked(nonce, destination, f.evmChainId, f.evmBridge),
            abi.encodePacked(value, uint64(138), height, f.network, f.flags, uint8(0))
        );
    }

    function _put(bytes memory into, uint256 at, bytes memory value) internal pure {
        for (uint256 i = 0; i < value.length; i++) {
            into[at + i] = value[i];
        }
    }

    /// @dev Unsigned LEB128, as core-rs writes varints.
    function _leb128(uint256 v) internal pure returns (bytes memory out) {
        do {
            uint8 b = uint8(v & 0x7f);
            v >>= 7;
            out = bytes.concat(out, bytes1(v == 0 ? b : b | 0x80));
        } while (v != 0);
    }

    function _require(bool condition, string memory what) internal {
        if (!condition) _violate(what);
    }

    function _violate(string memory what) internal {
        if (bytes(violation).length == 0) violation = what;
    }
}

/// @notice The EvmBridge's invariants over any sequence of mints, signed mints, resubmissions,
///         faulty locks, burns, transfers and permits: wNIM exists only for locks to this bridge minted
///         once, each with its destination's next nonce, less what was burned.
contract EvmBridgeInvariants is Vectors {
    EvmBridge internal bridge;
    BridgeHandler internal handler;

    function setUp() public {
        _loadVectors();
        IOracle.HeaderFormat memory format = IOracle.HeaderFormat({
            headerLength: uint16(_uint(".headerLayout.length")),
            blockNumber: uint16(_uint(".headerLayout.blockNumber[0]")),
            timestamp: uint16(_uint(".headerLayout.timestamp[0]")),
            parentElectionHash: uint16(_uint(".headerLayout.parentElectionHash[0]")),
            stateRoot: uint16(_uint(".headerLayout.stateRoot[0]")),
            historyRoot: uint16(_uint(".headerLayout.historyRoot[0]"))
        });
        MockOracle oracle = new MockOracle();
        // A window no run fills, so that no header's slot is written twice.
        oracle.setWindow(type(uint64).max);
        oracle.setHeaderFormat(3, format);
        bytes20 nimiqBridge = bytes20(_bytes(".nimiqBridge"));
        bridge = new EvmBridge();
        bridge.setOracle(address(oracle));
        bridge.setNimiqBridgeAddress(address(nimiqBridge));
        bridge.setNimiqNetworkId(5);
        bridge.setLockParser(3, address(new LockParser()));

        handler = new BridgeHandler(bridge, oracle, nimiqBridge, format);
        bytes4[] memory selectors = new bytes4[](6);
        selectors[0] = BridgeHandler.lock.selector;
        selectors[1] = BridgeHandler.faulty.selector;
        selectors[2] = BridgeHandler.resubmit.selector;
        selectors[3] = BridgeHandler.burn.selector;
        selectors[4] = BridgeHandler.transfer.selector;
        selectors[5] = BridgeHandler.permitAndTransfer.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// @notice A lock mints exactly when it has no fault, carries its destination's next nonce and
    ///         comes from the destination, by its call or its signature, and moves the supply, the
    ///         balance and the nonce by that lock alone; every burn and transfer within a balance,
    ///         permitted ones included, moves the balances by its amount.
    function invariant_everyCallBehaves() public view {
        assertEq(handler.violation(), "");
    }

    /// @notice The supply grows only by the locks minted and shrinks only by what was burned.
    function invariant_theSupplyIsWhatWasMintedLessWhatWasBurned() public view {
        assertEq(bridge.totalSupply(), handler.minted() - handler.burned());
    }

    /// @notice No lock mints twice.
    function invariant_noLockMintsTwice() public view {
        assertEq(handler.mintedTwice(), 0);
    }

    /// @notice Each destination's mint nonces run 1 to N: its last consumed nonce is how many of
    ///         its locks minted, and each consumed the next one.
    function invariant_eachDestinationsNoncesRunOneToN() public view {
        for (uint256 i = 0; i < handler.actorCount(); i++) {
            address actor = handler.actors(i);
            assertEq(bridge.mintNonces(actor), handler.mints(actor));
        }
    }

    /// @notice All wNIM is held by the actors, so their balances add up to the supply.
    function invariant_theBalancesAddUpToTheSupply() public view {
        uint256 sum;
        for (uint256 i = 0; i < handler.actorCount(); i++) {
            sum += bridge.balanceOf(handler.actors(i));
        }
        assertEq(sum, bridge.totalSupply());
    }
}
