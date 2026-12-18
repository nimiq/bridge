# Nimiq Interoperability Bridge — Architecture

This document describes the Nimiq cross-chain bridge: its components, how they interact, the
security assumptions it rests on, and the mechanisms that keep the two chains consistent.

The design is **chain-agnostic**: the Nimiq protocol side is parameterized over the counterpart
chain (hash function, endianness, address format, burn-payload layout), and nothing in the core
protocol names a specific external chain. The concrete integration is the **EVM**
([§ 6](#6-evm-implementation)): first Polygon Amoy, and the same contracts on Ethereum Sepolia.

> Code provenance: the Nimiq protocol changes live in
> [`core-rs-albatross`](https://github.com/nimiq/core-rs-albatross), branch `albatross-next`
> (*core-rs* below). The external-chain contracts, relayer, and user tooling live in this
> repository.

> **Design revision: implemented.** This document describes the bridge as built. It was written
> as the target design and implemented in core-rs and this repository; the end-to-end
> suite runs it against the core-rs commit pinned in `tests/e2e/docker/nimiq-node/PIN`, and the
> [test plan](./bridge-test-plan.md) tracks what is tested. The revision changed the earlier
> design as follows:
>
> 1. **Per-redeemer nonces** replace per-target nonces with open redemption and the EVM's
>    per-transaction minted map. The EVM contract ships `mint` and `mintWithSignature` from its
>    first version (§ 4.3).
> 2. **Generic oracle forwarder**: the relayer commits caller-tagged records from the EVM
>    oracle's `forward(bytes)` instead of reading bridge burn events (§ 2.2, § 4.2).
> 3. **Ring-buffer entries are Merkle nodes** over the overwritten value and the new value,
>    replacing chaining to the previously written entry; proofs never expire (§ 4.1).
> 4. **Release fee from the released amount** (`value + fee == amount`) replaces charging the
>    proof signer (§ 4.4).
> 5. **Blake2b-256 for every bridge commitment**, replacing Keccak256; burn data gains
>    `block.chainid` (§ 5.4, § 6.2). Adopted first for mints and the EVM oracle, then extended
>    to the burn direction.
> 6. **Full macro block headers**: the EVM oracle stores validated Nimiq macro headers, and mints
>    prove against the header's `history_root` instead of the bridge-specific Keccak256 history
>    tree. That tree stays in core-rs, dormant (§ 2.1, § 4.1).
>
> 7. **Double-hashed record-tree leaves**: `leaf = blake2b256(blake2b256(record))`, the OpenZeppelin
>    pattern, so a record can never pass as an inner node (§ 4.2). Fixes review finding K1.
> 8. **A release succeeds or is invalid**: a burn-release that would fail makes its block invalid
>    instead of being included as a failed transaction, so no failure is ever charged to anyone.
>    The block producer orders releases before oracle updates and drops any that turn
>    unappliable; the mempool admits only releases that would succeed (§ 4.4). Fixes review
>    finding K2.
> 9. **Transfers name their redeeming deployment**: a lock names the EVM chain id and bridge
>    contract that may mint it, and a burn names the Nimiq bridge account that may release it, so
>    no second or redeployed bridge can redeem another's transfers (§ 4.3). Fixes review
>    finding K3.
> 10. **Header formats per protocol version**: the EVM oracle reads each header through the
>    format its owner set for the header's version, and follows core-rs's version rule, so a
>    Nimiq upgrade that changes the header layout needs no redeployment (§ 4.1). The EVM bridge
>    likewise reads locks with a parser its owner sets per protocol version, so a new
>    history-record or transaction encoding needs none either (§ 6.1). Fixes review finding K4.
>
> Open questions and known issues are collected in § 8.

---

## 1. Overview

The bridge is a **lock-and-mint / burn-and-release** bridge with **on-chain verification on both
sides**. A relayer only transports data.

- **Nimiq → external chain (lock & mint).**
  1. A user locks NIM in a *bridge contract account* on Nimiq. The transaction names the
     destination address, that destination's next *mint nonce*, and the EVM chain and bridge
     contract that may mint it.
  2. A relayer submits Nimiq macro block headers, in order, to an *oracle contract* on the
     external chain: every one, or where gas costs most, as on Ethereum, only the election
     blocks. The oracle checks that each header follows from the last and stores its hash.
  3. The destination, or anyone holding its signed authorization, presents the lock's history
     record, a proof into a header's `history_root`, and the header to the external *bridge
     contract*.
  4. The contract verifies the hashes up to the oracle, checks the lock succeeded, is addressed
     to the Nimiq bridge and names this contract, checks the nonce, and mints wrapped NIM (wNIM).
- **External chain → Nimiq (burn & release).**
  1. A user burns wNIM, naming a Nimiq target and that target's next *release nonce*. The
     bridge contract forwards the burn data through the external oracle, which tags it with the
     bridge's address. The tagged pair is the *record*.
  2. Once the EVM chain finalizes the burn's block, the relayer adds the record to a Merkle tree
     and publishes the root to an *oracle contract account* on Nimiq.
  3. The target signs a *burn-release*: a transaction from the Nimiq bridge account to the
     target, carrying the record and a proof.
  4. Nimiq consensus parses the record, checks its source, proof, signature and nonce, and pays
     out NIM from the locked balance, with the fee taken from the released amount.

**Trust.** The party that moves value never has to be trusted: the destination chain's
consensus or contract code verifies every redemption. The trusted parties are the **oracle
owners**, who attest to source-chain state — Nimiq macro headers one way, record-tree roots the
other (§ 5.1).

**Replay protection** is a strictly sequential nonce per *redeemer*, the account that receives
the transfer on the destination chain. Only the redeemer can consume it, so a third party cannot
displace a legitimate transfer by racing it with a colliding nonce (§ 4.3).

**The relayer is a generic transport.** It carries Nimiq macro headers one way and origin-tagged
records the other, and interprets neither. Each bridge contract accepts only facts from its
counterpart, so the same oracles and relayer can serve other contract pairs (§ 5.1).

## 2. Components

```mermaid
flowchart LR
    subgraph EXT["External chain (EVM)"]
        EB["Bridge contract<br/>(wrapped-NIM token)<br/>mint / mintWithSignature / burn"]
        EO["Oracle contract<br/>inbound: validated Nimiq macro headers, ring buffer of block hashes<br/>outbound: forward(bytes) → DataForwarded"]
        EB -- "entryAt(index)" --> EO
        EB -- "forward(burn data)" --> EO
    end

    subgraph OFF["Off-chain"]
        REL["Relayer<br/>(evm-relayer)<br/>generic transport: record indexer + Merkle tree + proof API<br/>oracle updater both directions"]
        TOOL["User tooling<br/>(python-bridge-tool CLI)<br/>init / status / lock / burn / mint"]
        SPON["Sponsor / gas-abstraction service<br/>(future, separate from the oracle relayer)"]
    end

    subgraph NIM["Nimiq (core-rs-albatross)"]
        NB["BridgeContract account<br/>(AccountType 5)<br/>lock / burn-release<br/>(release signed by target)"]
        NO["OracleContract account<br/>(AccountType 4)<br/>ring buffer of<br/>record-tree roots"]
        HIST["Macro block headers<br/>+ history tree proofs<br/>(history_root)"]
        NB -- "get_hash_at_index" --> NO
    end

    REL -- "submit(macro header)" --> EO
    REL -- "oracle Update tx<br/>(owner-signed)" --> NO
    REL -- "raw macro headers<br/>head-block subscription" --> HIST
    REL -- "scan DataForwarded events<br/>(finalized blocks)" --> EO
    SPON -. "mintWithSignature<br/>(user-signed authorization)" .-> EB
    TOOL -- "mintNonces(dest)<br/>burn(target, nonce, amount)<br/>mint [as dest], or EIP-712 authorization → sponsor" --> EB
    TOOL -- "GET /proof, /root" --> REL
    TOOL -- "lock tx (recipient_data = nonce ++ dest ++ chainId ++ evmBridge)<br/>getBridgeNonce<br/>history proof + raw header<br/>burn-release tx [as target]" --> NIM
```

### 2.1 Nimiq protocol layer (core-rs)

Two native account types, activated by the **protocol v3 upgrade**
(`policy/upgrades/v3.rs: BRIDGE_ORACLE_CONTRACTS`); transactions touching them are invalid below
protocol version 3.

| Component | Location (core-rs) | Purpose |
|---|---|---|
| `OracleContract` (AccountType 4) | `primitives/account/src/account/oracle_contract.rs` | Owner-updated ring buffer: the root of trust for external-chain state |
| `BridgeContract` (AccountType 5) | `primitives/account/src/account/bridge_contract/` | Custody of locked NIM; consensus-verified burn-release with replay protection |
| Validation VM | `primitives/transaction/src/account/bridge_contract/core.rs` | Non-Turing-complete stack machine that parses release payloads inside consensus |
| History tree proofs | `blockchain/src/history/`, `primitives/mmr/`, `primitives/transaction/src/history_proof.rs` | Inclusion proofs against a header's `history_root`, verified on the EVM |
| Mempool and block production | `mempool/src/`, `blockchain/src/block_production/`, `primitives/account/src/accounts.rs` | Releases are admitted only if they would succeed, revalidated every block, and dropped by the producer if stale (§ 4.4) |
| RPC surface | `rpc-server/src/dispatchers/{oracle,consensus,blockchain}.rs` | Deployment and updates, oracle queries, bridge nonces, raw headers, history proofs |

**OracleContract.**

- State: `owner`, `balance` (creation deposit), `hash_count: u16` (ring-buffer size `n`, fixed
  at creation), `latest_index: Option<u64>` (global, never wraps). The slots are a subtrie, one
  leaf per written slot (`PREFIX_SLOT ++ u16 slot → AnyHash`); a slot never written is the zero
  hash and has no leaf. The account and what an update writes therefore stay small whatever
  `hash_count` is, so state-sync chunks and block diffs stay within the network's response limit.
- `hash_count` is at most `Policy::ORACLE_MAX_HASH_COUNT` (500), over 8 h of retention at one
  write a minute. Creation deposits `hash_count` × `Policy::ORACLE_SLOT_DEPOSIT` (1,000 NIM per
  slot), which pays for the leaves the ring can grow to.
- Updates are owner-signed **signaling transactions** (`IncomingOracleTransactionData::Update`).
  Each written value turns slot `i mod n` into a Merkle node over the slot's old value and the new
  value (§ 4.1). One update writes at most `hash_count` values, so reverts stay sound.
- An update carries no nonce. The chain's refusal of a transaction it already holds is what keeps
  an update from being written twice, so its data must be canonically encoded: the owner signs a
  re-serialization of the data, while the chain recognizes a transaction by its bytes.
- All values use one hash algorithm. `ChangeOwner` (owner-signed) rotates the owner.
- The owner withdraws the deposit in steps. Each fee-less withdrawal deletes the written slots the
  remaining deposit no longer pays for, at most `Policy::ORACLE_SLOTS_PER_WITHDRAWAL` (50), so one
  transaction's work stays bounded. The first withdrawal below the deposit closes the oracle for
  good: it takes no more updates, and every bridge on it stops releasing (§ 5.1). The last one,
  at zero balance, prunes it.

**BridgeContract.** One instance per external chain.

- State: `owner`, `oracle_address` (immutable), `balance` (locked NIM), `source_chain_id`,
  `chain_config`, `transaction_count`, and a subtrie of per-target release nonces
  (`PREFIX_NONCE ++ address → BridgeNonce`). The `owner` field has no consensus power.
- `chain_config` makes the design chain-agnostic
  (`primitives/transaction/src/account/bridge_contract/core.rs: ChainConfig`):

  | Field | Meaning |
  |---|---|
  | `chain_id: u32` | Must equal `source_chain_id` |
  | `hash_function: AnyHash` | Hash of the record tree: Blake2b, Sha256, or Keccak256 (Sha512 rejected). The EVM instances use Blake2b |
  | `address_format` | `Nimiq` / `Ethereum` (20 bytes), `Bitcoin` (20–64), `Custom` |
  | `endianness` | Byte order of the external chain's encodings |
  | `block_time` | Informational |
  | `validation_program` | The release-payload parser (below) |
  | `max_proof_depth: u32` | Bound on the record-tree levels of a path. The buffer levels are exactly one plus the slot's writes since the index, a number the oracle fixes |
  | `source_contract` | The only external contract whose records this bridge accepts (§ 4.2) |

- Creation checks (consensus): the oracle exists and is an oracle account; its hash algorithm
  matches `hash_function`; the validation program is **extraction-only** (no `Assert` /
  `PushExpected*`, which would make every release fail and lock the funds forever) and has at
  most 64 operations (§ 5.2); `source_chain_id ≠ 0`; `source_contract` is set.
- **Lock (incoming):** any transaction to the bridge address increases `balance`. Nimiq does not
  interpret its `recipient_data`; the EVM contract parses it (§ 3.1).
- **Burn-release (outgoing):** signed by the target it pays (§ 3.2). Consensus hashes the payload
  twice to get the leaf, `blake2b256(blake2b256(payload))`, before folding the path (§ 4.2). A
  release that fails any check is **invalid**, not failed: the bridge's failure handler returns an
  error, so a block containing it is rejected (§ 4.4). Its `sender_data` must be canonically
  encoded: the target signs a re-serialization of it, while the chain recognizes a transaction by
  its bytes, so a relayer could otherwise give a signed release a second hash. A release has one
  form: it pays a basic account, carries neither recipient data nor flags, and its transaction
  `proof` field is empty. The target signs, so its address is a key's and holds a basic account or
  nothing: a release naming any other recipient type would fail on the recipient's side in every
  block, while the mempool checks only the bridge's side (§ 4.4). The hash leaves `proof` out and
  nobody signs it, so anyone who relays a release could otherwise pad it up to a block body under
  the same hash, and every history node would store the padding and have to send it in history
  sync.
- A bridge is never pruned, not even at a zero balance. Honest releases never take the creation
  deposit, so only a compromised oracle owner can drain it (§ 5.1), and the drained bridge keeps
  its nonces, takes locks and releases again once refilled.

**Validation VM.** Parses the release *payload* — for a forwarded record, the whole
`source ++ data` — inside consensus. About 30 opcodes: constants, bounds-checked reads
(`LoadBytes`, `LoadU64`/`LoadU32` with explicit endianness, `LoadAddress` = 20 bytes,
`LoadEvmU64` = a 32-byte big-endian word that must fit a u64, `LoadEvmU64Scaled(divisor)` = the
same word divided at 256-bit width before narrowing), overflow-checked arithmetic, comparisons,
stack ops, a forward-only `JumpIfZero` (no loops, so execution terminates), and
`Store(name)` / `Load(name)`. A release program must store `source_contract`, `amount` (luna),
`target_address`, `target_nonce`, `burn_block_height`, `target_chain_id` and `bridge_address`;
consensus requires `bridge_address` to equal the address of the bridge account executing the
release. Offsets from the payload go through `checked_data_range`. A program has at most
`Policy::MAX_BRIDGE_PROGRAM_OPERATIONS` = 64 operations, checked at creation. `LoadBytes`, `Dup` and
`Load` copy up to the whole payload and the stack is unbounded, so the cap is what bounds a run.

**Nimiq history commitments.** Every macro block header carries a `history_root`, which
validators sign: the root of the epoch's **history tree** up to that block. It is a Merkle
mountain range (MMR) over every historic transaction of the epoch — ordinary transactions in
either wire format, successful or failed, and inherents. Rules, from core-rs `primitives/mmr`
and `historic_transaction.rs`:

- **Leaf:** `blake2b256(u64be(1) ++ serialize(HistoricTransaction))`.
- **Node:** `blake2b256(u64be(leaves under the node) ++ left ++ right)`, ordered.
- **Root:** peaks bagged right to left, each merge prefixed with the leaves it covers. Prefix 1
  marks leaves and prefix ≥ 2 marks nodes, so the two cannot be confused.
- **Encoding:** `HistoricTransaction` is serde/postcard, not fixed-width. `block_number`,
  `block_time`, enum tags and byte-array lengths are LEB128 varints; `network_id` and flags are
  single bytes; `value` and `fee` are 8-byte big-endian; addresses are 20 bytes. For a lock the
  data is `HistoricTransactionData::Basic` (tag 0) wrapping `ExecutedTransaction::Ok` (tag 0)
  wrapping the full serialized transaction, which must use the **Extended** wire format (tag 1),
  since only that format carries `recipient_data`.

The tree includes failed transactions and inherents, so the EVM verifier filters from the leaf
itself (§ 6.1). Proofs are core-rs's `HistoryTreeProof`: proof nodes, the leaf position and
`mmr_size` (the number of MMR nodes, not leaves). A proof against a checkpoint needs the leaf
count at that header, or it matches only the epoch's final root.

The header is verified through its content serialization, whose Blake2b hash is the block hash.
From version 2 it is exactly **371 bytes**, with no varints: network (1), version (2),
block_number (4), round (4), timestamp (8), parent_hash, parent_election_hash, interlink hash
(32 each), seed (96), extra-data hash, state_root, payload-commitment root, `history_root` (bytes
307–339), diff_root (32 each). The EVM contracts take these offsets from the format the oracle
holds for the header's version (§ 4.1).

**RPC surface added for the bridge** (core-rs):

| Namespace | Methods |
|---|---|
| `oracle` | `getOwner`, `getLatestIndex`, `getEarliestIndex`, `getWindowSize`, `getLatestData`, `getEntry`, `getSlots` (at most 1000 slots per call) |
| `consensus` | `createNewOracleTransaction` / `sendNewOracleTransaction`, `createNewBridgeTransaction` / `sendNewBridgeTransaction` |
| `blockchain` | `getBridgeNonce`, `getRawTransactionByHash`, `getTransactionHistoryProof` (a `HistoryTreeProof` against a given macro block, with the tree's size at it; needs `index_history`) and `getRawMacroHeader` (the 371-byte content serialization) |

`getTransactionHistoryProof` serves over RPC the proof the light-client network request
`RequestTransactionsProof` already carried.

The bridge-specific Keccak256 history tree of the earlier design stays in core-rs, dormant. Nodes
build it only with the opt-in `keccak256_proofs` setting (off by default; it needs
`index_history`), and `getKeccak256HistoryRoot` and `getKeccak256TransactionProof` return an error
otherwise. Nothing in this design uses it.

### 2.2 External-chain layer

Each external chain hosts two contracts (the EVM instances in § 6.1):

- **Bridge/token contract** — the wNIM token.
  - `mint` and `mintWithSignature` take the lock's history record, an MMR proof, a header, an
    oracle index and a ring segment. They verify the three-segment proof (§ 3.1), parse the
    lock, and mint to its destination. `mint` requires the destination as caller;
    `mintWithSignature` accepts the destination's signed authorization from any submitter.
  - `burn(target, nonce, amount)` burns the caller's tokens and forwards the burn data through
    the oracle. The nonce is the *target's* next release nonce, read from Nimiq.
- **Oracle contract** — two roles, neither bridge-specific.
  - *Inbound:* an owner-submitted **chain of Nimiq macro headers**, each checked against the
    previous one and stored as its block hash in a ring buffer of Merkle nodes (§ 4.1). It knows
    Nimiq's header formats, one per protocol version, not the bridge.
  - *Outbound:* a permissionless **forwarder**, `forward(bytes data)`, emitting
    `DataForwarded(source = msg.sender, data)`. It never inspects the bytes. The relayer commits
    each event as the record `source ++ data`.

### 2.3 Relayer — `evm-relayer/`

One Rust process running either or both directions (`[evm_to_nimiq]` / `[nimiq_to_evm]`). It
holds both oracle-owner keys, persists state in LMDB and serves a small HTTP API. It reads only
the EVM oracle's `DataForwarded` events and Nimiq macro headers, and never submits a bridge
transaction. It is **liveness infrastructure**: it cannot forge a transfer, but nothing moves
without its oracle updates (§ 6.3).

### 2.4 User tooling — `python-bridge-tool/`

The `bridge-tool` CLI deploys the Nimiq oracle and bridge accounts (`init`), reports status, and
runs the user flows: `lock` and `mint` (§ 3.1), `burn` (§ 3.2). It builds and signs Nimiq
transactions byte-for-byte (`bridge_tx_builder.py`) and talks to the EVM RPC, a Nimiq RPC,
and the relayer's proof API (§ 6.4).

## 3. Transfer flows

### 3.1 Nimiq → external chain (lock & mint)

```mermaid
sequenceDiagram
    autonumber
    actor U as User (Nimiq key + destination EVM key)
    participant NB as Nimiq BridgeContract
    participant N as Nimiq chain
    participant R as Relayer
    participant EO as External Oracle
    participant EB as External Bridge (token)
    participant S as Sponsor (optional, never the oracle relayer)

    U->>EB: mintNonces(destAddress) → n
    U->>NB: transfer NIM, recipient_data = [nonce = n+1 ++ destAddress ++ evmChainId ++ evmBridge]
    N-->>N: next macro block covers the lock (nonce not interpreted)
    R->>N: getRawMacroHeader(macroHeight)
    R->>EO: submit(header)  [owner-signed, in order: every macro block, or every election block]
    Note over EO: header checks of § 4.1<br/>buffer[i mod n] = blake2b256(buffer[i mod n] ++ blockHash)
    U->>N: getTransactionHistoryProof(txHash, macroHeight) → history record + MMR proof
    U->>N: getRawMacroHeader(macroHeight) → header bytes
    U->>EO: from Submitted events, ring = [slot value before index, hashes written to the slot since]
    alt destination submits
        U->>EB: mint(historicTx, mmrProof, header, index, ring)   [from destAddress, gas in POL]
    else sponsor submits with the destination's authorization
        U-->>S: sig = EIP-712 MintAuthorization(leaf) signed by destAddress
        S->>EB: mintWithSignature(historicTx, mmrProof, header, index, ring, sig)   [gas paid by S]
    end
    EB->>EO: entryAt(index) → buffer[index mod n]
    EB-->>EB: MMR proof → header.history_root, blake2b256(header) → blockHash, ring → buffer entry
    EB-->>EB: record is Basic + Ok, Extended, recipient == Nimiq bridge, networks match
    EB-->>EB: authorized? msg.sender == destAddress, or signature by destAddress
    EB-->>EB: nonce == mintNonces[destAddress] + 1 → store
    EB->>U: mint the lock's value in wNIM (luna) to destAddress
```

Key points:

- **The lock is an ordinary Nimiq transfer.** Its 56-byte `recipient_data` holds the
  destination's next mint nonce, the destination, and the EVM chain id and bridge contract that
  may mint it (§ 6.1). Nimiq does not interpret any of it; the locker reads the nonce from the EVM
  contract first.
- **The EVM proof has three segments.** The MMR proof takes the history leaf to the header's
  `history_root`. The header bytes take that root to the block hash. The ring segment takes the
  block hash to the oracle's current slot value: the slot's value before `index`, then every hash
  written to the slot since, from the oracle's `Submitted` events (§ 6.1).
- **Any macro header of the lock's epoch works.** The history tree covers the epoch so far, so a
  lock is provable against every macro block of its epoch from the first one after it, up to the
  election block that closes it. The oracle holds every election block, and between them every
  macro header or one every few batches (§ 4.1), so no lock is left without one. A lock mints
  once the oracle stores the next of them: with election blocks only, once its epoch closes, up
  to 12 hours later.
- **The redeemer's consent is required; submission is open.** `mint` takes consent from the
  caller; `mintWithSignature` from a signature, and the submitter pays gas. The signature path is
  what later allows sponsored, gas-free minting. Nonce rules and their consequences are in § 4.3.
- **The destination must be able to consent:** an EOA the user controls, or a contract wallet via
  `mint` or EIP-1271. Exchange deposit addresses cannot mint, which the team considers correct.

### 3.2 External chain → Nimiq (burn & release)

```mermaid
sequenceDiagram
    autonumber
    actor U as User (bridge-tool, EVM key to burn and the target's Nimiq key to release)
    participant EB as External Bridge (token)
    participant EO as External Oracle
    participant R as Relayer
    participant NO as Nimiq OracleContract
    participant NB as Nimiq BridgeContract
    participant N as Nimiq consensus

    U->>N: getBridgeNonce(bridge, myNimiqAddress) → n
    U->>EB: burn(target = my Nimiq addr, nonce = n+1, amount)
    EB-->>EB: burn tokens, data = target ++ nonce ++ amount ++ block.chainid ++ nimiqBridge
    EB->>EO: forward(data)
    EO-->>EO: emit DataForwarded(source = bridge, data)
    Note over R: wait until the node tags the block finalized
    R-->>R: record = source ++ data, leaf = blake2b256(blake2b256(record)), rebuild tree over all records
    R->>NO: Update { hashes: [newRoot] }  [owner-signed signaling tx]
    Note over NO: buffer[i mod n] = H(buffer[i mod n] ++ root_i)
    R-->>R: wait for macro-block inclusion, retry or resubmit
    U->>R: GET /proof/:burnTxHash → record + one path through tree and buffer + index i
    U->>NO: (via getAccount) confirm computeRoot(path, leaf) == buffer[i mod n]
    U->>NB: burn-release tx: sender = bridge, recipient = target,<br/>value = amount − fee, fee, sender_data = { record, path, i, signature by target }, proof empty
    N-->>N: recipient type basic, no recipient data or flags, the transaction's own proof field empty
    N-->>N: VM parses record → source / amount / target / nonce / chain id
    N-->>N: source == chain_config.source_contract, chain id == source_chain_id, bridge == this account
    N-->>N: value + fee == amount, recipient == target, signer == target
    N-->>N: nonce == storedNonce(target) + 1
    N-->>N: leaf = blake2b256(blake2b256(record)), path length ≤ max, computeRoot(path, leaf) == buffer[i mod n]
    N->>U: bridge balance −= amount, target += value, fee → block reward
```

Key points:

- **The nonce belongs to the target.** The burner reads the target's last consumed nonce
  (`getBridgeNonce`), adds one plus any burns still in flight, and burns. Burning to one's own
  address is the supported case (§ 4.3).
- **The target must sign the release**, so the target is a key-controlled basic account. The fee
  comes from the released amount, so the target needs no NIM beforehand. A signed release is an
  ordinary transaction anyone can broadcast.
- **The record names its origin and its destination.** A burn-shaped record forwarded by any
  other contract enters the tree but can never release NIM (§ 4.2), and a burn releases only from
  the Nimiq bridge account it names.
- **Fresh proofs always exist.** The record tree is append-only over all records, so every new root
  re-commits every earlier record. The tool proves against the newest root, since a proof ending
  in the oldest slot can be invalidated by the next oracle update.
- **A release succeeds or never lands.** A stale or duplicate release is dropped before it reaches
  a block and costs nobody anything (§ 4.4).

## 4. Data consistency between the chains

Each direction answers one question: how does the destination chain know a claimed source-chain
fact is real, final, and not double-spent? Four mechanisms answer it.

### 4.1 Ring-buffer oracles (the root of trust)

Both oracles store a fixed-size **ring buffer** of `n` slots (`hash_count` on Nimiq,
`WINDOW_SIZE` on the EVM) whose entries are **Merkle nodes**. Each write replaces a slot with the
hash of its old value (left) and the new value (right): a record-tree root on Nimiq, a block hash
on the EVM. The global index `i` never wraps; the slot is `i mod n`. Notation: `stored[i]` is the
value written at index `i`; `buffer[i mod n]` is what the slot holds *now*.

```mermaid
flowchart TB
    subgraph S0["slot 0 — global indices 0, n, 2n, …"]
        direction LR
        Z0["zero hash"] --> D0["stored[0] = H(0 ++ v_0)"] --> DN["stored[n] = H(stored[0] ++ v_n)"] --> D2N["stored[2n] = H(stored[n] ++ v_2n)"]
    end
    subgraph S1["slot 1 — global indices 1, n+1, 2n+1, …"]
        direction LR
        Z1["zero hash"] --> D1["stored[1] = H(0 ++ v_1)"] --> DN1["stored[n+1] = H(stored[1] ++ v_(n+1))"] --> D2N1["stored[2n+1] = H(stored[n+1] ++ v_(2n+1))"]
    end
    SM["… one independent chain per slot. The buffer holds the newest entry of every chain."]
```

**A proof ends in the slot's current value.** From the committed value it passes through the
slot's previous value (left sibling), then through each later value written to the slot (right
siblings). So:

- **A proof is known only after the write lands**, because its first buffer node depends on the
  index the write receives.
- **Proofs never expire; they grow** by one node per rotation of the buffer. **Known
  limitation:** on the EVM a header arrives every minute, so the 1024-slot buffer rotates about
  every 17 hours. A lock minted a year late carries about 513 extra nodes and costs about 0.72M
  gas with a 16-node history proof. Polygon's 128 KB transaction limit fits at most 4,046 extra
  nodes, for about 5.2M gas, so after about 7.9 years a mint no longer fits. Polygon runs Prague,
  so both figures are EIP-7623's calldata floor: the proof's size sets the cost, not hashing it.
  This is accepted: it only affects locks left unminted, and minting promptly avoids it. An oracle
  of election blocks takes two headers a day, so its buffer rotates about every 1.4 years, and a
  lock minted a year late carries no extra node.
- **Retention window.** A transaction whose proof was fixed at signing stays valid while its slot
  is not overwritten: about `n` further writes. After that it is extended by one node, and
  re-signed only if the signature covered the path. An EIP-712 mint authorization covers only the
  lock, so a sponsor can extend it; a signed Nimiq release covers the path, but Nimiq's own
  transaction validity window (§ 5.3) binds first anyway.

Chaining to the overwritten entry keeps proofs short: an overwritten entry costs one node per
rotation, not one per write as a linear chain would.

**Properties.**

- **Tamper-evidence:** each slot commits to every value ever written to it, and the `n` slots
  together to the whole history. The owner can append lies but cannot rewrite history unnoticed.
- **Domain separation:** a buffer node must hash exactly like an inner node of the proof format
  it extends. On Nimiq that is `MerklePath`'s plain `H(left ++ right)`. On the EVM the buffer holds
  block hashes, so the proof passes through the header preimage between the MMR and the buffer.
  A header must have exactly its version's length, and every format is longer than 72 bytes, so
  neither a 64-byte buffer node nor a 72-byte MMR node can pose as a header. Leaves must never be
  mistakable for nodes: the history tree separates them by its prefixes, the record tree by
  hashing leaves twice (§ 4.2).
- **Stable addressing:** entries are referenced by global index; an old index still names its
  slot, and the path length says how many rotations ago it was written.
- **Bounded state:** `hash_count` (at most 500 on Nimiq; 1000 on the current Amoy deployment,
  which predates the cap) and `WINDOW_SIZE` (1024) cap storage. On Nimiq each slot is a leaf of
  its own, paid for by the creation deposit.
- **Monotonicity:** the EVM oracle accepts only the next height it stores; the Nimiq oracle only
  appends. Neither mutates an existing index.

**Header validation on the EVM oracle.** Each `submit` carries one header (371 bytes in versions
2 and 3) and must pass these checks before its hash is written:

| Check | Catches |
|---|---|
| `version` equals the previous header's, or is one higher on an election block (core-rs's own rule), checked before any other field | headers of the wrong protocol version, upgrades off an election block |
| `version` has a header format, and the length is exactly that format's | malformed input, a new version whose format is not set yet |
| `network` equals the configured Nimiq network | a relayer on the wrong network |
| `block_number` equals the previous height plus `headerInterval`, a whole number of batches that divides the epoch: the batch length, 60, or for an oracle of election blocks the epoch length, 43,200 | skipped, repeated or reordered macro blocks, and micro blocks |
| `timestamp` not below the previous header's, the anchor's for the first (core-rs's own rule) | stale or mis-ordered headers |
| `parent_election_hash` equals the hash of the last election block stored | headers from another fork or epoch |
| an election block (`(height − anchorHeight) % blocksPerEpoch == 0`) becomes the new last election hash | keeps the election chain linked |

Election blocks are counted from the anchor, not from zero. core-rs defines them relative to the
network's genesis height (`Policy::is_election_block_at`), and testnet's genesis (3,032,010) is not
a multiple of the epoch length. A checkpoint's `parent_hash` points to a micro block, so macro
headers link through the election chain and the header interval instead.

**Election blocks only.** An oracle deployed with a header interval of one epoch
(`headerInterval` = `blocksPerEpoch` = 43,200) takes exactly the next election block, and every
check above still holds. Every header is an election block, so the parent-election check links
each one to the last, and the version may rise on any of them; `getDataForHeight` still computes
the index. The EVM bridge needs no change, since it accepts any macro header of a lock's epoch. A
lock waits for the election block that closes its epoch, up to 12 hours; in exchange the owner
submits two headers a day instead of 1,440. Any whole number of batches that divides the epoch
works the same way: the oracle then stores one macro block in that many, every election block
among them. The oracle checks only that the interval divides the epoch, since it does not know the
batch length; an interval that is not a whole number of batches names heights that are no macro
blocks, so the oracle would never advance. The relayer and the oracle-verifier read the header
interval from the oracle and accept any such interval of the node's chain, refusing every other;
the tool reads it to find the header a lock is proven against. `bridge-tool deploy` makes only
such intervals: election blocks on Ethereum and Sepolia (§ 6.5) and every macro block elsewhere,
and with `--headers` a number of batches for another. The choice is fixed once the oracle is
deployed.

The oracle starts from an **anchor election block** fixed at deployment. The constructor takes
the anchor's header and the format of its version, checks the header's length and network, and
reads its height, timestamp and version. It keeps the anchor's hash, not its header, so the first
stored header is the one a header interval later: the checkpoint one batch later, or for an oracle
of election blocks the next election block. The constructor also takes the network's genesis block
number, only to refuse an anchor that is not an election block: the anchor's hash is the first
header's parent election, and elections are counted from the anchor, so an oracle anchored on a
checkpoint would refuse every header. The relayer checks the anchor against its node's chain too,
and at start that the oracle's `latestElectionHash` is the hash of the node's last election block at
or before the oracle's latest height: another one halts. When the oracle refuses the node's next
header for its parent election, the relayer compares the two again. Another election block halts;
the node's own means the header's format reads the hash at the wrong offset, which halts when that
is the format of the oracle's latest version, which is fixed, and is retried in the first header of
a new version, whose format the owner can still correct.
**Known limitation:** a lock from the epoch the anchor closes can never be proven, because no
header of that epoch is stored. Deployment order makes this unreachable: create the Nimiq bridge
account after the anchor election block. Transfers to the address before creation are not
mintable anyway (§ 6.1), so no mintable lock can predate the anchor. A replacement oracle is
held to the same rule: it must be anchored at or before the oldest unminted lock (§ 6.1). None of
these checks verifies the validators' justification: a malicious owner can still fabricate a
consistent header. They catch software faults, and every stored value is a real block hash anyone
can compare with their own node (§ 5.1). Verifying the justification would make the oracle
trustless, but validators sign with BLS on MNT6-753, which the EVM cannot verify without a
zero-knowledge proof; that is research, not planned work. Proofs against the header's
`state_root` are possible later and not needed now.

**Protocol upgrades.** The header layout is per protocol version. Every version starts with the
network id and the version; for the rest, the owner sets each version's **header format** with
`setHeaderFormat` (§ 6.1): its exact length and the offsets of `block_number`, `timestamp`,
`parent_election_hash`, `state_root` and `history_root`. The oracle checks a header with the format
of its version, and consumers read fields through it (`headerFormat`). The version is checked first,
against the height the next header must have, so no field is ever read through the format of a
version the oracle does not expect. A version activates at an election block once enough validators
signal support, so its height is not known in advance, but it ships in a core-rs release well
before; its format, and the bridge's lock parser for it (§ 6.1), should be set by then. An upgrade
that keeps the history-record encoding sets the same `LockParser` again for the new version. A
header whose version has no format is rejected, so a late format stalls the oracle without losing
anything: once the format is set, the relayer resubmits and headers are accepted gap-free. A late
parser likewise only delays the new version's locks, which mint once it is set. A new format can be set only for the version after the last
stored header's, and corrected freely until the first header of that version is stored. From then
on, and for the anchor's version from deployment, the length and the offsets the oracle checks
(`block_number`, `timestamp`, `parent_election_hash`) are fixed, so no stored header is ever
validated differently. `state_root` and `history_root`, which the oracle never reads, stay
correctable, so a wrong root offset needs no redeployment; consumers read a format when they use it.
No two fields of a format may overlap. Formats do not cover two other changes an upgrade could
make, each of which needs a redeployment of the EVM contracts: a different batch or epoch length
(the header interval, the election check and the index of a height depend on them), and a
different width of a header field. A different history-record or transaction encoding needs no
redeployment: the bridge reads locks with the parser its owner set for the version they were
written under (§ 6.1). The oracle records the height of each version's first header, the
election block that activated it (`versionStart`), because that block closes an epoch that ran
under the previous version: its history holds records of the previous version.

**Reorgs of Nimiq micro blocks** are handled by the account layer: every oracle and bridge state
change writes receipts that revert it exactly.

### 4.2 Merkle commitments (facts inside a root)

| Direction | Tree | Leaf | Proof |
|---|---|---|---|
| Nimiq → external | Nimiq's history tree (MMR per epoch), root = header `history_root` | `blake2b256(u64be(1) ++ historic transaction)`; only `Basic` + `Ok` locks are accepted | MMR proof, header preimage, ring segment |
| External → Nimiq | Relayer's record tree over every `DataForwarded` event, any source | `blake2b256(blake2b256(source ++ data))`; an EVM burn is `bridgeAddress ++ target ++ nonce ++ amount ++ chainId ++ nimiqBridge` | One Nimiq `MerklePath` through tree and buffer |

- **The leaf is the whole fact.** It is a full historic transaction or a full origin-tagged
  record, and the destination re-parses it: the EVM bridge parses the Nimiq encoding, Nimiq runs
  the validation program. Whatever the proof commits to is what gets paid out.
- **Each consumer filters by origin.** Both commitments are generic, so origin checks turn "the
  oracle attested this" into "the counterpart bridge said this": the EVM bridge requires the lock's
  recipient to be the Nimiq bridge account; the Nimiq bridge requires
  `record.source == chain_config.source_contract`. Dropping either would let any Nimiq transaction
  mint, or any EVM contract release.
- **Each transfer names its redeemer.** Origin checks say who sent a fact, not who may act on it.
  A lock therefore names the EVM chain and contract that may mint it, and a burn names the Nimiq
  bridge account that may release it. Without this, a second or redeployed bridge, which starts
  with empty nonce counters, would redeem every historical transfer again, since proofs never
  expire.

  | Scenario | Stopped by |
  |---|---|
  | New EVM bridge on the same chain | its address differs from the one named in older locks |
  | The same bridge on a second EVM chain, or at the same address on another chain | the chain id |
  | A second Nimiq bridge account with the same source contract | the Nimiq bridge address in the burn |
  | The EVM owner repointing `nimiqBridgeAddress` | earlier burns name the old Nimiq bridge and release only there |

  A consequence for migrations: unredeemed transfers stay redeemable only on the deployment they
  name, so an old deployment must keep working until they are drained, or an explicit handover
  must be designed. An immutable minimum lock height alone would not suffice: it covers a
  sequential redeployment, but not two deployments live at once, and not the burn direction.
- **Leaves can never pass as nodes.** An inner node hashes 64 bytes; a record-tree leaf's outer
  hash always takes 32. Without the double hash, a forwarded record of exactly 64 bytes would also
  be a valid inner node, and its second half could be the hash of a forged record naming the
  bridge as its source; that record would verify and release NIM. Anyone can forward records of
  any length, so this rule is what keeps the source-contract check meaningful. The history tree
  gets the same guarantee from its leaf and node prefixes.
- **Single-record trees are legal.** The root is then the leaf, `blake2b256(blake2b256(record))`,
  and the path holds only buffer levels, so the first burn through a fresh bridge is releasable.

### 4.3 Replay protection and ordering

Both directions use a **strictly sequential nonce per redeemer**. The redeemer owns a counter on
the destination chain; the initiator embeds the redeemer's next nonce in the source transaction;
only the redeemer can consume it, in order. Source chains do not interpret the nonce, beyond an
EVM burn refusing one outside the range Nimiq releases.

**Why per redeemer.** Scoping nonces to the recipient while letting anyone redeem is
front-runnable: an attacker sends dust to address *A* with *A*'s next nonce, redeems it first, and
the legitimate transfer can never be redeemed. When only the redeemer can consume a nonce, it
alone decides which committed transfer takes it. Nonces were chosen over transaction-hash lists
because they are familiar on EVM chains, use less storage, and do not depend on validity-start
heights.

| Layer | Mechanism |
|---|---|
| EVM mint | `mintNonces[destination]` must increase by exactly one; consent is the destination's own call (`mint`) or its EIP-712 authorization (`mintWithSignature`). A re-submitted lock carries a consumed nonce, which also makes each authorization single-use |
| Nimiq release | Per-target nonce in the bridge's subtrie; the release must be signed by the target and carry `stored(target) + 1`. Reverts restore the previous nonce |
| Nimiq lock / EVM burn | Neither checks that the nonce is the redeemer's next; an EVM burn refuses one outside 1 to 2^64 − 1. The initiator reads the redeemer's counter and embeds the next value |
| Relayer | Deduplicates by (tx hash, log index); defense in depth only |

Consequences:

- **Consent is reserved to the redeemer; submission is not.** Nobody, relayer included, redeems
  without the redeemer's consent. A signed redemption can be submitted by anyone: via
  `mintWithSignature` (the sponsor pays gas), or as a broadcast Nimiq release (the fee comes from
  the amount). Without a sponsor, the destination needs POL for `mint`.
- **A redeemer's transfers redeem strictly in order.** An unredeemed transfer holds up that
  redeemer's later ones until it is redeemed.
- **Colliding nonces lose value.** If two committed transfers carry the same redeemer and nonce,
  only one can be redeemed; the other's NIM or burned wNIM is lost. The team accepted this, on a
  par with bridging to a key one does not control.
- **The bridge is a self-transfer facility.** These rules hold together only when initiator and
  redeemer are the same person. The redeemer's key is the user's own, and the wallet redeems the
  transfer it created, identified by its transaction, never "the next record for nonce *k*".
  Sending to another party through the bridge is not a supported use.
- **An open burn authorization holds its release nonce.** A sponsor can submit a
  `BurnAuthorization` at any time until its deadline. If the holder meanwhile burns to the same
  target with the same release nonce, both can be mined and one burn's wNIM is lost. Wallets sign
  short deadlines, and before another burn to that target wait for the authorization to be used or
  to expire, or cancel it on chain by consuming its nonce, for example with a permit of zero.
- **Never sign for a lock you did not create.** An attacker can lock dust with a user's next
  nonce and ask the user to sign a mint authorization for it; if signed, the user's own pending
  lock is lost. Wallets show the lock's transaction and amount, and refuse locks they have no
  record of.

### 4.4 Finality and value conservation

- **Nimiq facts are attested only at macro blocks**, every one, in order. Macro blocks are
  BFT-final.
- **External facts are ingested only once final**: once the EVM node tags their block, or a later
  one, `finalized`. A persisted block cursor makes ingestion restart-safe, gap-free and
  exactly-once, and never passes the finalized block. A reorg of a finalized block is outside the
  model (§ 5.5).
- **Value conservation on Nimiq:** a release debits the bridge by exactly the parsed amount;
  consensus enforces `tx.value + tx.fee == amount`, pays `value` to the target and `fee` to the
  block reward. The sum of releases never exceeds the sum of burns. Nimiq also rejects a
  zero-value release, so the fee must be strictly less than the burned amount; for a one-luna burn
  the only valid fee is zero. The mempool reserves `value + fee` against the bridge like any
  sender.
- **A release succeeds or is invalid.** Nimiq normally includes a failing transaction as *failed*
  and charges its fee; a transaction that cannot even pay for its failure is *invalid* and makes
  its block invalid. Releases are always treated the second way: the bridge's failure handler
  returns an error. The bridge is therefore never debited for a failure, and nobody pays for one.
  Otherwise a target could sign many releases of one burn and drain the bridge through their
  fees, or zero-fee failing releases would fill blocks for free. Three rules keep this live:
  - *Consensus:* a block containing a release that fails any check is invalid.
  - *Block producer:* the producer already drops a transaction that turns out unappliable in the
    block being built and retries, cutting the block after 2,000 re-executions
    (`MAX_REEXECUTED_TRANSACTIONS`, core-rs `5a3637f18`), so a stale release cannot stop block
    production. What the bridge adds is ordering: releases go before oracle updates in a block, so
    an update overwriting the slot a proof ends in never invalidates a release in the same block.
    Without it, a bad release still costs the producer its whole selected batch for that round.
    A second release with the same nonce is already excluded by the mempool rule below.
  - *Mempool:* a release is admitted only if the full check passes against current state (proof
    ends in the slot's current value, nonce is the target's next, signature, source and chain id
    correct). Nothing on the recipient's side can refuse an admitted release, since a release pays
    a basic account (§ 2.1). One release per (bridge, target) is held, since only the target's next
    nonce passes. A later release to the target, of the same burn at another fee or of another burn
    with the same nonce, replaces the pending one if its fee is higher by a tenth, rounded up, and
    by one luna at least; otherwise it is refused with the fee it needs (`FeeTooLowToReplace`). The
    replacement passes the full check before the pending release is evicted, and a replaced release
    is refused if it comes back. The fee comes out of the burned amount, so a release can be
    replaced a few hundred times at most, even for the whole supply: a bound on the relay work a
    target causes without paying for it. After each block, every pending release is checked again
    from what its admission found, and evicted unless its nonce is still the target's next, its
    slot still holds the value its proof ends in, its oracle still exists and the bridge still
    covers it. Its record, path and signature cannot change while it waits, so neither the program
    nor the path runs again.

  The producer and mempool rules are node policy, but every validator needs them, or it wastes
  block space and re-execution on releases that cannot land.
- **Value conservation on the EVM:** minting requires the lock's recipient to be the Nimiq bridge.
- **No unit conversion:** wNIM has NIM's 5 decimals, so its base unit is the luna. A mint credits
  the lock's value and the program reads a burn's amount as is (§ 6.2): no constant can mis-scale
  an amount, and every balance can be burned and released in full. `bridge-tool init` refuses an
  EvmBridge whose `decimals()` is not 5, and the verifier alarms on one. Neither check is
  consensus's, and a Nimiq bridge's account does not show its program, so a bridge created any
  other way must be checked by hand against its creation transaction.

## 5. Security model and assumptions

### 5.1 Trusted parties

| Party | Trusted for | Worst case if malicious or compromised |
|---|---|---|
| **Nimiq oracle owner** (relayer key) | Integrity of record-tree roots, and the oracle's continued existence | Attests a fabricated root and releases **up to the bridge's locked balance**; cannot skip nonce or format checks. Or withdraws from the oracle's deposit, which needs only the owner's signature: the first withdrawal below the deposit closes the oracle, every release of its bridges then fails closed, and their custody is **frozen for good**. Nothing leaves a bridge, but the oracle never returns: its address is the hash of its creation, which the chain includes only once, and a bridge's `oracle_address` is immutable |
| **EVM oracle owner** (relayer key) | Integrity of Nimiq macro headers and of every version's header format; the oracle checks linkage, not signatures | Fabricates a consistent header and mints **unbacked wNIM**, unbounded. Honest faults are rejected by the header checks, and a fabricated header is detectable at once: its hash is no Nimiq block hash. A wrong format is as visible: the verifier compares the format of every version it knows with core-rs's layout; a version it does not know is reported, not checked |
| **EVM bridge owner** | Wiring: `setOracle`, `setNimiqBridgeAddress`, `setNimiqNetworkId`, and the lock parser of every protocol version (`setLockParser`) (2-step ownership, no timelock) | Repoints the token at a malicious oracle at any time — equivalent to owning the oracle. A malicious lock parser mints as much, and no more. Neither can happen quietly: the verifier alarms on every change until someone has reviewed it (§ 5.5) |
| **Nimiq bridge/oracle deployer** | Creation parameters (`chain_config`, `source_contract`, oracle binding — all immutable) | A wrong program or hash bricks or mis-parses releases; creation checks reject the known mistakes |
| **Relayer (operationally)** | **Liveness only** | Outage stalls transfers; nothing is lost, since the oracle accepts no gaps and the relayer catches up (§ 5.3) |

The design is **oracle-trust-minimized, not oracle-trustless**: one key per direction attests
state (both can belong to one operator). Everything downstream is verified by consensus or
contract code, and every attestation is publicly recomputable. Threshold oracle ownership fits the
current interfaces (`ChangeOwner` on Nimiq, two-step transfer on the EVM) and is the natural
hardening.

**The legal model.** The external legal opinion on the operating structure treats the **oracle** —
both oracle contracts and the relayer — as the only component with centralized aspects,
independent of the bridge and without bridge-specific understanding. It attests generic
commitments and never parses, filters, redeems or submits a transfer. The client initiates every
bridge transaction; any sponsor is a separate service.

### 5.2 What requires no trust

- **Redemption does not depend on the operator.** Mint and release verify proofs against public
  data. From the oracles' public histories a redeemer can rebuild any payload and proof without
  the relayer's API; what needs an oracle owner is getting new state attested. A sponsor gains no
  power: tokens go to the destination, and the authorization names one lock.
- **Verification is in-consensus.** Nimiq release checks are account-layer consensus rules that
  validators cannot skip and reorgs revert exactly. EVM mint checks are contract code.
- **The forwarder is neutral.** Any contract can forward, the relayer commits everything, and the
  Nimiq bridge trusts only records from its source contract.
- **DoS bounds:**
  - *Release payload:* `Policy::MAX_TX_SENDER_DATA_SIZE` (5,000 bytes of `sender_data`) leaves
    4,897 bytes with an empty path; payload and path share that budget.
  - *Path length:* `max_proof_depth` bounds the record-tree levels. The buffer levels are exactly
    one plus the slot's writes since the index, so a proof through an old index is as long as the
    oracle makes it, within the `sender_data` budget; a proof against the newest root has one.
  - *Parsing:* the VM has no loops, bounds-checks every read and runs at most 64 operations,
    each copying at most the payload, so a run copies at most 313,408 bytes. The worst program
    allowed takes about a third of an Ed25519 signature check; without the cap, one that fills
    the 2,112 bytes of creation data took ten checks.
  - *Oracle updates:* at most `hash_count` values per Nimiq update.
  - *Fees:* a release is admitted only if it would succeed, including the bridge covering
    `value + fee`; a fee above the amount fails `value + fee == amount`. Failing releases never
    reach a block (§ 4.4).
  - *Release checks:* admission runs the validation program, bounded as above, and one hash per
    path node, at most what fits the `sender_data` budget, and only for releases. After each
    block, the mempool checks every pending release again with one nonce read per release and one
    oracle read per bridge (§ 4.4). Read once per release instead, a 65,535-slot oracle cost
    0.6 ms each: 180 ms per block with 300 pending releases, where it now takes under 1 ms.
  - *Forwarded data:* length-capped by the EVM oracle (§ 6.1). The record tree grows with every
    user of the oracle, and a root costs a hash per record; § 6.3 gives what that costs.

### 5.3 Liveness and windows

- **Nimiq transaction validity.** A signed Nimiq release expires after the protocol's validity
  window (`Policy::TRANSACTION_VALIDITY_WINDOW`, 7,200 blocks, about two hours), long before its
  oracle slot is overwritten. It is then re-signed against a fresh proof. EVM transactions and
  mint authorizations do not expire on their own; burn authorizations and permits carry a deadline.
- **Relayer downtime.** The EVM oracle accepts headers only in order, so after an outage the
  relayer submits the backlog, several per transaction. Nothing is skipped; the cost is one header
  per header interval missed: per 60 Nimiq blocks, or per 43,200 for an oracle of election blocks.
  The relayer's node must still hold the backlog: every node keeps only the election blocks of
  epochs older than its `max_epochs_stored`, so after a longer outage the oracle advances only
  with headers from a node that kept them. An oracle of election blocks needs none of the pruned
  blocks, only a node that ran through the outage: one that state-synced after an election never
  had the election blocks before it.
- **History-proof availability.** The history-proof RPC needs a node with `index_history`.
  History nodes enable it by default; a full node can enable it at any time, and the index is
  rebuilt from the history the node holds. A full node keeps a lock's epoch until the election
  that closes the next one: 12 to 24 hours on mainnet with the default `max_epochs_stored = 1`,
  and 12 hours more for each further epoch stored. A full node that has just state-synced holds
  only the current epoch, and also the previous one when it synced within the two-hour validity
  window after an election. After that only a history node can serve the proof. Wallets therefore
  save the proof and header once the lock is final, against a header the oracle stores; they never
  expire. With an oracle of election blocks that is the election block closing the lock's epoch,
  so the proof can be fetched only from that block on: a full node keeps it for 12 more hours.
  The bridge tool saves nothing (§ 6.4), so a lock it mints more than about a day late needs an
  indexed history node. When `mint` has to stop for the header the oracle stores, it says until
  when a full node serves the proof.
- **Nonce management is a wallet problem.** Wallets track pending nonces persistently, as
  Ethereum wallets do. A retry resends the *same signed bytes*: Nimiq deduplicates only
  byte-identical transactions, so a rebuilt lock is a second lock with the same nonce, and only one
  can mint. Never sign the same transfer twice.

### 5.4 Cryptographic assumptions

Collision resistance of Blake2b-256, which every bridge commitment uses in both directions, and
Ed25519 (Nimiq) and secp256k1 (EVM) signatures. Keccak256 appears only inside EIP-712 digests,
where the standard fixes it. On the EVM, Blake2b relies on the EIP-152 `blake2f` precompile.
Nimiq compares hashes in constant time (`add_constant_time_eq_typed_arr`).

### 5.5 Outside the security model

These failures cannot be prevented by the design. Each must be **detected and alarmed**, never
silently absorbed.

- **An external reorg of a finalized block** can erase a burn that Nimiq has already released NIM
  against, and nothing recovers it. The relayer commits only blocks the EVM node tags
  `finalized`, so this takes a failure of the chain's finality, which no confirmation depth would
  rule out either: on Polygon a depth was weaker still, as Polygon has reorged 157 blocks (February
  2023) while its milestones finalize a block within seconds. On Ethereum the finalized block is
  two to three epochs, 13 to 19 minutes, behind the tip. The relayer knows each chain the bridge
  runs on by its ID, and refuses any other: Ethereum, Ethereum Sepolia, Polygon and Polygon Amoy.
  A finality that stalls stalls relaying with it, safely; the relayer warns, and `/relay-status`
  shows the lag, once the finalized block trails the tip by more than the chain's finality does
  when it works (four epochs on Ethereum, about five minutes on Polygon). The relayer records the
  last processed block's hash (`EvmFinalityAnchor`) and re-checks it every cycle. A changed hash raises `FinalityViolation`, which operators treat as
  halt-and-reconcile. A node that can no longer serve the block reports `AnchorMissing`, so a
  pruned RPC is not mistaken for an attack.
- **A compromised oracle owner** (§ 5.1) is bounded on Nimiq by the locked balance and unbounded
  on the EVM. The control is detection: an independent verifier (`oracle-verifier`) recomputes
  every attested value; on the EVM every stored value must equal the Nimiq block hash at that
  height. It also pairs every `Minted` log with the lock its leaf names, so a mint that no lock
  backs, or that pays a lock other than it locked, raises an alarm even within the bridge's
  headroom. Once the verifier knows every lock, a mint whose leaf the node cannot prove must have
  the amount of a lock with its destination and nonce. It holds the oracle's header format of
  every version it knows, protocol version 3 and later as their layouts are added, to core-rs's
  layout of that version, and reports a version it does not know without checking it. Every
  change of the bridge's wiring or lock parsers, of the EVM oracle's header formats, or of either
  EVM contract's owner leaves a log, and every change of the Nimiq oracle's owner a `ChangeOwner`
  transaction. Each raises the alarm on every round until an operator has reviewed it and set
  `reviewed_evm_configuration_block` or `reviewed_nimiq_configuration_block` to its block or
  later, so a repoint cannot happen quietly, not even one undone before the next round, and the
  deployment's own wiring is reviewed once. A reviewed block must not lie past the newest block
  the verifier has read every change up to and that can no longer be replaced: the EVM block the
  node tags finalized, which the block it reads the contracts at never lies below, and Nimiq's
  last macro block. A later one raises the alarm, since a change up to it could count as reviewed
  unseen. The Nimiq oracle's changes are read from its history, so a node whose history does not
  reach the oracle's creation leaves the check incomplete.

## 6. EVM implementation

The first deployment targets **Polygon Amoy (chain id 80002)**. This section instantiates the
generic design. The same contracts, relayer and tool deploy unchanged on **Ethereum Sepolia (chain
id 11155111)**; § 6.5 lists what differs there.

### 6.1 Contracts (`evm/`)

**`EvmBridge`** (`evm/bridge/contracts/1_EvmBridge.sol`), the wNIM token:

- ERC-20 `WrappedNIM` (`wNIM`) with NIM's 5 decimals, so one base unit is one luna; OpenZeppelin
  `Ownable2Step`.
- ERC-2612 `permit` (OpenZeppelin `ERC20Permit`): a holder approves a spender by signature, and
  anyone submits it, so a relay such as `nimiq/gasless-transfer` can move wNIM for an account
  without gas. Permits share the domain of the mint authorizations (step 4 below). It is named
  `Nimiq Bridge`, not after the token as most permits are, so clients must read it from
  `eip712Domain()` (EIP-5267) rather than assume `name()`. Permits are ECDSA only: a contract
  wallet uses `approve`.
- Owner wiring: `setOracle(address)`, `setNimiqBridgeAddress(address)` (the Nimiq bridge's 20 raw
  bytes as an EVM `address`), `setNimiqNetworkId(uint8)` (non-zero; `mint` refuses to run until
  set), and `setLockParser(uint16 version, address parser)`: the `ILockParser` contract that reads
  the locks of a protocol version, or zero to remove it. Deployment sets `LockParser`, which is
  `NimiqUtils.parseLock`, for the current version; an upgrade that keeps the encoding takes it
  again, and one that changes it needs a new parser. A version without one mints nothing, and its
  locks wait until it is set. An oracle that replaces another through `setOracle` must be
  anchored at or before the oldest unminted lock: a lock before its anchor can never be proven
  (§ 4.1), so it would never mint.
- `mint(bytes historicTx, MmrProof mmrProof, bytes header, uint256 index, bytes32[] ring)` —
  callable only by the lock's destination — and `mintWithSignature(…, bytes signature)` —
  callable by anyone. Both run:
  1. **Proof.** `leaf = Blake2b.hash(u64be(1) ++ historicTx)`. Fold `mmrProof` into an MMR root
     exactly as core-rs does (below). Take the format of the header's version from
     `IOracle(oracle).headerFormat(version)`, and require `header.length` to equal its
     `headerLength` and the MMR root to equal the `history_root` at its offset;
     `blockHash = Blake2b.hash(header)`. Fold the ring: `acc = Blake2b.hash64(ring[0], blockHash)`,
     then `acc = Blake2b.hash64(acc, ring[j])`; `acc` must equal `IOracle(oracle).entryAt(index)`.
  2. **Parse** `historicTx` with the parser of the protocol version its record was written under,
     `lockParserFor(version, block_number)`: the header's version, or the one before on the
     election block that activated it (`IOracle(oracle).versionStart(version)` equals the
     header's `block_number`), whose history is that of an epoch of the previous version. Macro
     blocks hold no transactions, so every lock it commits is from that epoch. For the current
     encoding the parser is `LockParser`, which parses strictly (`NimiqUtils.parseLock`):
     canonical LEB128 varints, no trailing bytes, `data` = `Basic` wrapping `Ok`, and a transaction in the **Extended** format
     with `recipient == nimiqBridgeAddress`, `recipient_type == Bridge`, `flags == 0` and
     `sender != nimiqBridgeAddress`. The bridge's own creation transaction is addressed to the
     bridge and succeeded, so `flags == 0` is what keeps it from being read as a lock.
     `sender_data` and `proof` are skipped by length, never interpreted. `recipient_data` is
     exactly 56 bytes: the nonce (u64, big-endian), the destination (20), the EVM chain id (u64,
     big-endian) and the EVM bridge address (20). Transfers made to the bridge address before it
     was created have `recipient_type` Basic and are not mintable. The bridge then checks the
     parsed `recipient == nimiqBridgeAddress` and `sender != nimiqBridgeAddress` itself, so a
     faulty parser cannot mint a transfer that locked nothing.
  3. **Origin and redeemer.** The transaction's, the history record's and the header's network
     ids all equal `nimiqNetworkId`, and the lock's chain id and bridge address equal
     `block.chainid` and `address(this)`.
  4. **Consent.** `mint`: `msg.sender == destination`. `mintWithSignature`: the destination signs
     the EIP-712 struct `MintAuthorization(bytes32 leaf)` under the domain
     `{name: "Nimiq Bridge", version: "1", chainId, verifyingContract}`. ECDSA is tried first,
     then EIP-1271 `isValidSignature`, so an EOA whose code is delegated (EIP-7702) signs with
     ECDSA and a contract wallet with EIP-1271. The wallet computes `leaf` from its own lock.
  5. **Nonce.** The embedded nonce must equal `mintNonces[destination] + 1`; store it.
  6. **Mint** the lock's `value` to the destination, never to the submitter, and emit
     `Minted(destination, nonce, leaf, amount)`, with `leaf` indexed so the verifier and the tool
     find a lock's mint by its leaf. A zero-value lock would mint zero and consume its nonce,
     but none reaches the bridge: only a signaling transaction may have a zero value, and both
     the Nimiq bridge and step 2's `flags == 0` refuse those. Relaxing `flags == 0` would leave
     the Nimiq bridge the only check that keeps zero-value locks out.

  **MMR verification must match core-rs exactly** (`primitives/mmr/src/mmr/proof.rs`):
  `mmr_size` counts nodes, not leaves; the leaf position must be below `mmr_size`; exactly one
  leaf is proven and every proof node must be used; nodes are consumed peak by peak from the left,
  bottom-up within a peak; empty peaks right of the leaf arrive pre-bagged as one node; peaks are
  bagged right to left with the leaf-count prefix; a leaf that is its own peak is returned
  directly. A simplified verifier rejects valid core-rs proofs.

- `mintNonces(address)` — the last mint nonce consumed by a destination. It lives in its **own
  mapping**, apart from the permits' `nonces(address)`: a shared counter would let every permit
  invalidate a pending lock.
- `burn(bytes target, uint256 nimiq_nonce, uint256 amount)` — requires a 20-byte target other
  than the Nimiq bridge, which cannot pay itself, and the zero address, which no key signs for;
  `0 < nimiq_nonce < 2^64`, the nonces a release can carry; and `0 < amount ≤ 2^53 − 1`, in luna,
  since a release cannot carry more than `Coin::MAX_SAFE_VALUE`. It burns the caller's wNIM, packs
  `abi.encodePacked(bytes20 target, uint256 nimiq_nonce, uint256 amount, uint256 block.chainid,
  bytes20 nimiqBridgeAddress)` (136 bytes) and calls `IOracle(oracle).forward(data)`. It also
  emits `TokensBurned(to, nimiq_nonce, amount, chain_id)` for wallets and explorers: it is indexed
  by target and stays on the bridge's address when the oracle is replaced. The relayer never reads
  it. Whether the nonce is the target's next one is for Nimiq to check, not the contract.
- `burnWithAuthorization(address from, bytes20 target, uint256 nimiq_nonce, uint256 amount,
  uint256 deadline, bytes signature)` — the same burn of `from`'s wNIM, submitted by anyone, who
  pays the gas. `from` signs the EIP-712 struct `BurnAuthorization(address from, bytes20 target,
  uint256 nimiqNonce, uint256 amount, uint256 nonce, uint256 deadline)` under the domain of the
  mint authorizations, with ECDSA or EIP-1271 as there. `nonce` is `nonces(from)`, the sequence
  permits use: the contract does not check the release nonce, so that nonce alone could not keep
  an authorization from burning twice. The deadline bounds how long a sponsor can hold an
  authorization back (§ 4.3). It carries no fee, like `mintWithSignature`.
- **`Blake2b` library** (`evm/blake2b/contracts/Blake2b.sol`, one package, `@nimiq/blake2b`, that
  both Hardhat projects import): Blake2b-256 over the EIP-152 `blake2f` precompile at `0x09`,
  unkeyed, 32-byte digest.
  `hash(bytes)` for leaves, MMR nodes (72 bytes, one block) and headers; `hash64(a, b)` for buffer
  nodes. Both constructors run a known-answer self-test, so deployment fails on a chain without
  the precompile. A mint costs about 1,200 gas per hashed level and one Blake2b block per 128
  bytes (`docs/gas/blake2b/mint-matrix.md`); `evm/bridge/tests/EvmBridge.gas.test.js` measures
  mint by history-proof depth and ring length.

**`EvmOracle`** (`evm/oracle/contracts/2_EvmOracle.sol`):

- Ring buffer of `WINDOW_SIZE = 1024` slots. `submit(bytes header)`, and `submitMany` for catch-up,
  runs the header checks of § 4.1, computes `blockHash = Blake2b.hash(header)`, writes
  `buffer[i mod n] = Blake2b.hash64(buffer[i mod n], blockHash)`, stores the height in the same
  slot, updates the last election hash on an election block, records the height of the first
  header of each new version, and emits `Submitted(index, height, blockHash, newEntry)`. The
  constructor takes the anchor election block's header and its version's header format, the
  network's genesis block number, the epoch length, the header interval (a whole number of batches:
  the batch length, or the epoch length to store only election blocks), which must divide the epoch,
  and the network id; it checks the header, reads the anchor's height, timestamp and version from
  it, and refuses an anchor that is not an election block, a multiple of the epoch length after the
  genesis. The genesis is not stored. The anchor must be an election block at or before the Nimiq
  bridge account's creation (§ 4.1).
  Two-step ownership.
- `setHeaderFormat(uint16 version, HeaderFormat format)` — owner only: the length and the offsets
  of `block_number`, `timestamp`, `parent_election_hash`, `state_root` and `history_root` of the
  version after `latestVersion`, correctable until a header of that version is stored. After that,
  and for the anchor's version, only the root offsets can be corrected (§ 4.1). Emits
  `HeaderFormatSet`.
- A ring segment is rebuilt from `Submitted` events, fetched by their indexed `index`: the slot's
  value before index `i` is the `newEntry` of the slot's previous write (zero if none); the hashes
  written since are the later events with the same `index mod WINDOW_SIZE`.
- Views: `entryAt(index)`, `getDataForHeight(height)` (index and slot value while in the window),
  `headerFormat(version)`, `versionStart(version)` (the height of the election block that
  activated a version, zero for the anchor's), `latestHeight`, `latestVersion`, `nextIndex` (the
  index the next header is written at), `earliestIndex`, `windowSize`.
- `forward(bytes calldata data)` — permissionless; emits
  `DataForwarded(address indexed source, bytes data)` with `source = msg.sender`; keeps no state.
  `data.length` is capped at 3,584 bytes, so a record plus a full-depth path (4,897 − 20 − 32 × 32
  ≈ 3,850 bytes) still fits a Nimiq release, with margin for path bits and the index.

**Tests.** Beyond the existing forgery, replay, wrong-recipient and malformed-input suites:

- the signature path (wrong signer, reuse on another lock, reuse after the nonce is consumed,
  another chain or contract, EIP-1271, an EOA with delegated code, crediting the destination
  rather than the submitter);
- Blake2b known answers at every block boundary and a differential fuzz;
- **core-rs golden vectors**, mandatory because only they prove byte compatibility: real headers
  of each version, `HistoryTreeProof`s at several sizes and positions (a lone peak, the last leaf,
  a leaf left of bagged peaks), historic transactions in both formats, and a failed transaction,
  an inherent and the bridge's creation transaction that must be rejected;
- the oracle rejecting a gap, a repeated height, a wrong network, a decreasing timestamp, a wrong
  parent election hash, a wrong length and any version but the expected one, rejected before the
  rest of the header is read, and detecting testnet election blocks correctly;
- protocol upgrades: the next version accepted only on an election block, read in its own
  format and recorded as starting there, never an older or a skipped version, a stall on a version without a format that ends
  gap-free once it is set, and a format whose checked fields are fixed once its version is in use
  while its roots stay correctable;
- lock parsers: a lock is read by the parser set for its version, a version without one mints
  nothing until it is set, the locks of the election block that activated a version are read
  with the previous version's parser, also across a real version change of the oracle, and the
  bridge checks the recipient and sender whatever the parser reports;
- deployment binding: a lock naming another chain id or bridge contract does not mint; a burn
  naming another Nimiq bridge does not release; a second bridge deployment with fresh nonces
  cannot redeem the first one's history;
- release validity: a block containing a failing release is rejected; the producer places
  releases before oracle updates, so an update in the same block never invalidates one, and drops
  a release that turns unappliable; the mempool holds one release per (bridge, target), which
  only a fee higher by a tenth replaces, evicts releases whose nonce, slot or oracle went stale,
  and never debits the bridge for a failure; a withdrawn oracle fails its bridge's releases
  closed;
- golden vectors for the record tree and the Nimiq oracle, pinning the double-hashed leaf across
  Rust and Python, and a regression case in which a 64-byte forwarded record is used as an inner
  node to prove a forged record, which consensus must reject.

### 6.2 Nimiq bridge instance for Polygon Amoy

Deployed by `bridge-tool init`, or by `bridge-tool deploy`, which deploys the EVM contracts first,
with `POLYGON_AMOY_CHAIN_CONFIG` from `python-bridge-tool/src/bridge_tool/chain_config.py`. `init` must create the bridge account only
after the EVM oracle's anchor election block, and refuses otherwise (§ 4.1). It also refuses an
EvmBridge whose `decimals()` is not 5, since the program reads amounts as luna (§ 4.4). A
Nimiq bridge's account shows its oracle and source chain id, but neither its `source_contract`
nor its program, so when both configured Nimiq contracts already exist `init` keeps them only
with `--reuse`, the operator's word that this version of the tool created them for this
EvmBridge, and only if the bridge names the configured oracle and chain. A bridge left
over from an earlier EvmBridge would release nothing the new one burns.

| Field | Value |
|---|---|
| `chain_id` / `source_chain_id` | 80002 |
| `hash_function` | Blake2b |
| `address_format` | Ethereum |
| `endianness` | Big-endian |
| `block_time` | 2 s |
| `max_proof_depth` | 32 |
| `source_contract` | the `EvmBridge` address |
| Oracle | `hash_count = 1000`, Blake2b |

The **record** is `source ++ data`, 156 bytes:

```
bytes    0..20   source        (EVM address of the forwarding contract — the EvmBridge)
bytes   20..40   target        (20-byte Nimiq address)
bytes   40..72   nimiq_nonce   (uint256, big-endian)
bytes   72..104  amount        (uint256, big-endian, luna)
bytes  104..136  chain_id      (uint256, big-endian, block.chainid at burn time)
bytes  136..156  nimiq_bridge  (20-byte Nimiq bridge account that may release this burn)
```

The Amoy **validation program** (23 ops):

```
PushConst(0);  LoadAddress; Store("source_contract")   # consensus: == chain_config.source_contract
PushConst(72); LoadEvmU64;  Store("amount")            # luna, wNIM's base unit
PushConst(20); LoadAddress; Store("target_address")
PushConst(40); LoadEvmU64;  Store("target_nonce")
PushConst(40); LoadEvmU64; PushConst(0xFFFFFFFF); And; Store("burn_block_height")
PushConst(104); LoadEvmU64; Store("target_chain_id")
PushConst(136); LoadAddress; Store("bridge_address")   # consensus: == the executing bridge account
```

- The amount is read unscaled, since a wNIM base unit is a luna. Reading it tops out at `u64::MAX`
  luna and a release at `Coin::MAX_SAFE_VALUE`, both far above supply.
- `burn_block_height` is a required but unused field. `And` is the VM's logical and, so the stored
  value is always 1; reorg protection comes from committing only finalized blocks.
- The chain id is read from the record, so `target_chain_id == source_chain_id` actually binds; a
  value that does not fit a u32 is refused. Together with the source-contract check it rejects the
  same bridge address deployed on another chain. The Nimiq bridge address comes last so the
  other offsets stay unchanged. The blob is pinned byte-for-byte by core-rs
  `primitives/transaction/tests/chain_config_golden_test.rs`.
- **Units:** `1 NIM = 10^5 luna = 10^5 wNIM units`: wNIM has NIM's 5 decimals.

### 6.3 Relayer deployment — `evm-relayer`

- **EVM → Nimiq worker.** Scans the EVM oracle's `DataForwarded` logs in chunks of at most 1000
  blocks, up to the block the node tags finalized. A range the provider refuses is halved
  until one is served, and a block it refuses alone is read from its receipts
  (`eth_getBlockReceipts`, else each transaction's), which no cap on logs limits. The 128 blocks
  nearest the tip are read each with its header instead: a block whose bloom filter rules out the
  oracle's logs holds none, and the others' logs are asked for by the block's hash (EIP-234), or
  read from its receipts, one for each transaction the header lists. Behind a load balancer, a
  backend that has not imported a block yet may answer a range query for it with no logs, but geth
  and bor fail a query by an unknown hash, so the cursor waits for a backend that has the block. A
  node that answers such a query with no logs instead, as anvil does, is not caught.
  It persists the
  last fully processed block (`EvmBlockCursor`) after the range's records and any oracle update
  commit, so restarts resume at `cursor + 1`. A range's records are stored in one write,
  deduplicated by (tx hash, log index), undecoded as `source ++ data` in `ForwardedRecords`, so
  every root covers whole blocks. The tree has `blake2b256(blake2b256(record))` leaves in
  block-then-log order, which anyone replaying the event log obtains; the worker keeps them between
  cycles and rebuilds the tree from them. A changed root goes to the Nimiq oracle as an owner-signed
  `Update`, watched until inclusion and resubmitted if needed. Its only EVM configuration is the
  oracle address.
- **Nimiq → EVM worker.** On each macro block the oracle stores, every one, only the election
  blocks or one every few batches, it fetches the raw header (`getRawMacroHeader`) and submits
  it, strictly in order; after an outage it submits the backlog with `submitMany` first. It
  neither fetches proofs nor mints. Before submitting it checks the oracle's network ID, epoch
  length and header interval against the node's policy constants, as § 4.1 allows them, and the
  relayer exits on a mismatch or on a next header the node has pruned. A node never prunes an
  election block, but one that state-synced after an election never had the ones before it.
  `GET /relay-status` reports the header interval, since the newest height the oracle stores
  trails the Nimiq head by up to one header interval.
- **HTTP API** (Actix, optional Basic-auth and CORS): `GET /proof/:tx_hash` returns the record and
  one path through the tree and buffer to the slot's current value, with its index, one entry per
  log index, at most 64 from `?from_log_index=` on, found by the transaction's hash and served
  from the tree it built for that root;
  `GET /root` returns the current root, record count and index; `GET /relay-status` reports
  Nimiq → EVM progress, how far the EVM chain is final and the burn worker has scanned, and the
  deep-reorg alarms; `GET /info` names both bridges and both oracles, the EVM chain ID, the Nimiq
  network and the EVM oracle's header interval. With an EVM bridge configured, the Nimiq bridge
  is the one it names. The relayer refuses to start with an EVM bridge wired to another oracle
  than its workers', to another network than the EVM oracle's, or to another Nimiq bridge than a
  configured one, and reads the wiring again every polling interval: while the bridge's owner has
  rewired it so, `/info` answers 503. `/info` is for finding the contracts: an app that moves
  funds pins them, since it would otherwise trust the relayer, which has liveness power only,
  with where the funds go.
- **LMDB tables:** `ForwardedRecords`, `RecordLeaves` (each record's leaf by its index in the
  tree), `TransactionRecords` (each record by its transaction), `MerkleRoot` (each root with its
  index and the value it overwrote), `EvmBlockCursor`, `EvmFinalityAnchor`, `EvmFinalityProgress`
  (the tip and finalized block at the last cycle that read them), `DeepReorgAlarms`,
  `BurnRelayTarget`, `NimiqHeaderRelayProgress`, `NimiqHeaderSubmissions`.
- **Keys:** the Nimiq oracle owner key (`evm_to_nimiq.nimiq_oracle_private_key`, wrapped in
  `Sensitive`) and the EVM oracle owner key (`nimiq_to_evm.evm_private_key`), which also pays
  submit gas. Neither can redeem a transfer.
- **One relayer per deployment.** A duplicate with the same keys wastes oracle slots and gas but
  cannot mis-pay: every root it writes is the root of a record prefix, and a burn under a root
  written twice still releases once, by its nonce (test plan Y-13). Most roots land twice, so the
  Nimiq ring rotates up to twice as fast, and the two race the EVM owner's nonce: the loser's
  submissions queue behind the winner's and revert, at the owner's expense. A lagging duplicate
  may also write a shorter prefix after a longer one. The `oracle-verifier` reports such a root
  (`Shrunk`) but does not alarm on it: every record it commits to is real, and timing alone
  decides whether one lands, so it is no reliable sign of a duplicate either. A root of no prefix
  of whole blocks still alarms.
- **Forwarder spam** (test plan F-01). `forward` costs 23,654 gas alone and 2,933 per record when
  a contract loops over it; 3,584 bytes cost 165,220 and 32,127. A million empty records take about
  2.9 billion gas. What they cost, measured with `examples/forwarder_spam.rs` on a laptop:
  - *Log queries:* providers commonly cap an `eth_getLogs` answer at 10,000 logs, and one
    transaction forwarding 10,001 records, about 29 million gas, fits in a block. The relayer and
    the verifier read such a block from its receipts.
  - *Relayer:* keeps 64 bytes a record, the leaf and the tree's inner node, and its API as much
    again: 128 MB a million records. A cycle hashes each new record once and rebuilds the tree, a
    hash a record: 0.13 s at a million, the publish then waits a minute for a macro block.
  - *`GET /proof`:* an unknown hash is one lookup, 8 µs. The first request after a new root builds
    that root's tree, 0.15 s at a million; later ones read it, 16 µs. An answer holds at most 64
    of its transaction's records, 0.33 ms and 142 KB for empty ones, 583 KB at the forwarding cap;
    a client pages through a transaction of more with `?from_log_index=`. A whole answer of 10,000
    records took 11 ms and 22 MB.
  - *Verifier:* watching, it reads a block's logs once, from the block after the one the round
    before was pinned at (all of them again if a reorg replaced that block), hashes a record once
    when it reads it, and computes a root once per block holding records: a hash a record, 0.11 s
    at a million, the new blocks' roots in parallel. A record in every block, 23,654 gas each,
    keeps it up to about 18 million records a core, where one root takes a block's two seconds. A
    verifier that starts, or runs once, reads every log and computes every root: a hash per record
    per block holding records, quadratic when each record has a block of its own. On 16 cores it
    takes 0.48 s for a million records in 100 blocks, 3.9 s for 30,000 in 30,000 (48 s on one
    core) and 46 s for 100,000 in 100,000. A million in a million blocks would take about 80
    minutes; they cost 23.7 billion gas and 23 days of blocks. Every start pays it again, so run it
    watching.

### 6.4 User tooling — `bridge-tool` (python)

- **`lock <evmAddress> <amount>`** reads `mintNonces(evmAddress)` on the EVM chain, takes the next nonce,
  builds the transfer with
  `recipient_data = nonce ++ evmAddress ++ evmChainId ++ evmBridge` from its configuration, signs and
  submits, then waits until a macro block covers the lock, so the lock is final. It does not wait
  for the EVM oracle to store that header.
- **`mint <nimiqTxHash>`** waits for an attested macro header of the lock's epoch at or after the
  lock, fetches the history proof (`getTransactionHistoryProof`) and raw header from the Nimiq
  node, checks the record locally, finds the oracle index and ring segment from `Submitted` events,
  pre-flights with `eth_call`, and either calls `mint` (gas in POL) or emits the EIP-712
  authorization for a sponsor. An `eth_call` of `mint` from the destination needs no signature, so
  it also pre-flights a lock before its authorization is signed; the sponsor pre-flights
  `mintWithSignature` with the authorization.
- **`burn NQ… <amount>`** reads `getBridgeNonce`, burns on the EVM chain with the next nonce, polls
  `GET /proof` for the record, waits until the Nimiq oracle holds the value the path
  computes, and builds the release: Extended format, sender = bridge account (type 5),
  `sender_data = OutgoingBridgeTransactionData { payload, AnyMerkleProof::Blake2bPath(path bits,
  siblings — tree levels then buffer levels), oracle_state_index, SignatureProof }`,
  `value = amount − fee`, refusing any fee not strictly below the amount. It signs with the
  target's key and submits. The fee defaults to zero. Before burning it refuses an EVM RPC of
  another chain, an EvmBridge wired to another Nimiq bridge than the configured one, and a Nimiq
  bridge that releases another chain's burns: no bridge would ever release such a burn.
- The tool is for developers running one transfer at a time, end to end; unlike a wallet
  (§ 5.3), it does not track transfers in flight. It prints each transaction's hash once it is
  sent, so an unconfirmed transfer is finished with `mint` or `release`, not redone. A second
  transfer to a redeemer whose first is unredeemed takes the same nonce, so redeem each before
  starting the next. Private keys are cleared from the environment after loading and redacted
  from logs. The tool builds and signs every Nimiq transaction itself, `init`'s oracle and bridge
  creations included, and sends it raw: no key ever reaches a node, whose wallet would keep it.

### 6.5 Ethereum Sepolia

Ethereum Sepolia (chain id 11155111) takes no change to the contracts or the validation program:
configuration picks the chain, and the deployment which headers the EvmOracle stores.

- **Nimiq bridge instance.** `ETHEREUM_SEPOLIA_CHAIN_CONFIG` is § 6.2's blob with `chain_id`
  11155111 and `block_time` 12 s; the program, `max_proof_depth` and the stand-in
  `source_contract` are the same. `evm-relayer/vectors-gen` builds it with core-rs
  from the same fields as Amoy's, creates a bridge with it, and checks that each chain's bridge
  releases only a burn naming its own chain and itself (`crossChain` in `burn-vectors.json`). The
  tool picks the blob by `network.evm_chain = "ethereum-sepolia"`, and `init` refuses a chain it
  has no blob for. A Sepolia instance has its own Nimiq oracle and bridge: a bridge releases the
  burns of one source chain, and the NIM it holds backs only that chain's wNIM.
- **Finality.** As on every chain, the relayer commits a burn once the node tags its block
  finalized (§ 5.5), on Sepolia 13 to 19 minutes after it, so that only a failure of finality
  could erase it. The node must serve the tag, and `eth_getBlockReceipts` or
  `eth_getTransactionReceipt` for a block whose logs the provider refuses (§ 6.3).
- **Deployment.** `bridge-tool deploy` deploys the EvmOracle, anchored on the latest Nimiq
  election block and owned by the relayer's EVM key; the EvmBridge and its lock parser, owned
  by the deployer's; then runs `init` and wires the EvmBridge to the Nimiq bridge. The e2e
  harness deploys every instance with it, and `docs/ethereum-sepolia.md` is the runbook.
- **Headers and cost.** On Ethereum and Sepolia, `bridge-tool deploy` makes an EvmOracle of
  election blocks (§ 4.1) unless `--headers macro` says otherwise. The relayer then submits two
  headers a day. A `submit` costs 108,396 gas on average (`docs/gas/blake2b/oracle-report.txt`),
  so the relayer's EVM key spends about 217,000 gas a day, instead of some 156 million for every
  macro header. The price is mint latency: a lock mints once the election block that closes its
  epoch is stored, up to 12 hours later and 6 on average; `bridge-tool lock` says which block that
  is. `bridge-tool mint` first checks the lock's bridge, destination and nonce, then waits for
  that block if it is at most about ten minutes away, and otherwise exits with status 75 and
  says when to run it again and until when a full node serves the proof. The ring rotates about
  every 1.4 years, so a mint a year late carries no extra node (§ 4.1).

## 7. Repository map

| Path | Contents |
|---|---|
| `evm/bridge/` | `EvmBridge` (wNIM), `NimiqUtils`, `MmrVerifier`, `LockParser`, Hardhat tests |
| `evm/oracle/` | `EvmOracle` (macro-header store and `forward`), `IOracle` |
| `evm/blake2b/` | The `Blake2b` library both projects import, and its tests |
| `evm-relayer/` | Rust relayer (both directions) and proof API |
| `evm-relayer/src/verifier/` | `oracle-verifier`: recomputes every attested value from public chain data |
| `python-bridge-tool/` | `bridge-tool` CLI (deploy, status, lock, burn, mint) |
| `docs/` | This document and the [test plan](./bridge-test-plan.md) |
| core-rs `primitives/account/src/account/{bridge_contract,oracle_contract}*` | Consensus account types |
| core-rs `primitives/transaction/src/account/{bridge_contract,oracle_contract}*` | Transaction formats, validation VM, creation checks |
| core-rs `blockchain/src/history/`, `primitives/mmr/` | History tree and its proofs |
| core-rs `rpc-server/src/dispatchers/{oracle,consensus,blockchain}.rs` | Bridge and oracle RPC |

## 8. Open questions and known issues

**Open design questions.**

- **Separate signer and recipient** fields in the lock, which would let a lock pay an address that
  cannot consent.
- **EIP-3009** transfer authorizations (`transferWithAuthorization`, `receiveWithAuthorization`)
  for parity with Polygon gas abstraction; custom code, since OpenZeppelin does not ship them.
- **Upgrade and ownership governance**, including the owner powers of § 5.1.
- **Mint authorization deadline.** `MintAuthorization` has no expiry.

**Findings of the 2026-09-30 security review.** None is pending.

| # | Severity | Finding | Outcome |
|---|---|---|---|
| K1 | Critical | Record-tree leaves indistinguishable from inner nodes, allowing forged burns | Fixed by revision item 7 |
| K2 | High | Fee on a failed release unspecified | Fixed by revision item 8 |
| K3 | High | A redeployed or second bridge replays every transfer | Fixed by revision item 9 |
| K4 | High | Nimiq protocol upgrades halt the immutable oracle | Fixed by revision item 10; a change of batch or epoch length or of a field width still needs a redeployment (§ 4.1) |
| K5 | Medium | The anchor's own epoch is unprovable | Accepted limitation, avoided by deployment order and, for a replacement oracle, by its anchor (§ 4.1, § 6.1) |
| K6 | Low | Old locks carry long ring segments | Accepted limitation (§ 4.1) |
| K7 | Low | Zero-amount burns are never releasable | Already prevented by `burn` (`amount > 0`); now documented (§ 6.1) |

*Generated from the implementation as of 2026-08-18 (core-rs `albatross-next` @ `e657c16b4`),
revised through 2026-10-20 to describe the target design, and implemented as of 2026-11-05
(core-rs `albatross-next` @ `5546ba6cb`).*
