//! Bindings for the bridge's two EVM contracts.
//!
//! Both relay workers use the `EvmOracle`: one reads the records forwarded through it, the other
//! submits headers to it. The independent verifier reads it and the `EvmBridge`. The ABIs, the
//! types generated from them and the log-query limit they share are declared here once, under one
//! set of names, instead of being redeclared per consumer.

use ethers::{abi::Detokenize, prelude::*};
use nimiq_hash::{Blake2bHash, Blake2bHasher, HashOutput, Hasher};

use crate::halt::Halt;

mod forwarder;
mod oracle;

pub use forwarder::*;
pub use oracle::*;

abigen!(
    EvmBridgeContract,
    r#"[
        function totalSupply() external view returns (uint256)
        function decimals() external view returns (uint8)
        function oracle() external view returns (address)
        function nimiqBridgeAddress() external view returns (address)
        function nimiqNetworkId() external view returns (uint8)
        function lockParsers(uint16 version) external view returns (address)
        event Minted(address indexed destination, uint64 nonce, bytes32 indexed leaf, uint256 amount)
        event OracleSet(address indexed oracle)
        event NimiqBridgeAddressSet(address indexed nimiqBridgeAddress)
        event NimiqNetworkIdSet(uint8 nimiqNetworkId)
        event LockParserSet(uint16 indexed version, address parser)
        event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner)
        event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)
    ]"#,
);

/// What an `EvmBridge` is wired to. Its owner can rewire each of them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeWiring {
    /// The EVM oracle it mints against and forwards burns to.
    pub oracle: Address,
    /// The Nimiq bridge whose locks it mints and whose releases its burns name.
    pub nimiq_bridge: nimiq_keys::Address,
    /// The Nimiq network of that bridge.
    pub nimiq_network_id: u8,
}

impl BridgeWiring {
    /// Reads `bridge`'s wiring at block `at`. Halts on an address that holds no `EvmBridge`.
    pub async fn read<M: Middleware + 'static>(
        bridge: &EvmBridgeContract<M>,
        at: BlockId,
    ) -> anyhow::Result<Self> {
        let oracle = configured_view(
            bridge.oracle().block(at),
            "the EVM bridge's oracle",
            Halt::NotABridge,
        )
        .await?;
        let nimiq_bridge = configured_view(
            bridge.nimiq_bridge_address().block(at),
            "the EVM bridge's Nimiq bridge",
            Halt::NotABridge,
        )
        .await?;
        let nimiq_network_id = configured_view(
            bridge.nimiq_network_id().block(at),
            "the EVM bridge's Nimiq network ID",
            Halt::NotABridge,
        )
        .await?;
        Ok(BridgeWiring {
            oracle,
            // The contract packs the Nimiq address's 20 bytes into an EVM address.
            nimiq_bridge: nimiq_keys::Address::from(nimiq_bridge.to_fixed_bytes()),
            nimiq_network_id,
        })
    }
}

/// Whether a call failed because the contract answered it without a value of its type: it
/// reverted, or answered something undecodable. Retrying a call that failed otherwise may succeed.
pub(crate) fn unanswered<M: Middleware>(error: &ContractError<M>) -> bool {
    matches!(
        error,
        ContractError::Revert(_)
            | ContractError::AbiError(_)
            | ContractError::DecodingError(_)
            | ContractError::DetokenizationError(_)
    )
}

/// Reads `what`, a view of the contract at a configured address. An address that reverts it or
/// answers something undecodable holds another contract than the one configured, which retrying
/// cannot fix: `refused` makes the `Halt` that says so.
pub(crate) async fn configured_view<M: Middleware + 'static, T: Detokenize>(
    call: ContractCall<M, T>,
    what: &str,
    refused: fn(String) -> Halt,
) -> anyhow::Result<T> {
    let address = call.tx.to_addr().copied().unwrap_or_default();
    call.call().await.map_err(|error| {
        if unanswered(&error) {
            refused(format!("{address:?} does not answer {what}: {error}")).into()
        } else {
            anyhow::Error::new(error).context(format!("Failed to read {what}"))
        }
    })
}

/// The owner views of `Ownable2Step`, which the bridge and the `EvmOracle` both have. Kept apart,
/// so its call types do not clash with the `EvmOracle`'s `owner()`.
mod ownable {
    use ethers::prelude::*;

    abigen!(
        OwnableContract,
        r#"[
            function owner() external view returns (address)
            function pendingOwner() external view returns (address)
        ]"#,
    );
}

pub use ownable::OwnableContract;

/// Maximum number of EVM blocks covered by a single log query: most providers range-limit
/// `eth_getLogs`, so both the relayer and the verifier scan in chunks of this size.
pub const MAX_BLOCK_RANGE: u64 = 1_000;

/// Builds one filter for every log the verifier reads: the oracle's `DataForwarded` and
/// `Submitted`, the bridge's `Minted`, and every log either contract's owner-only setters and
/// ownership transfers leave. The two contracts' `OwnershipTransferStarted` share one signature.
/// It also passes one contract's log with the other's signature, so a reader must match each
/// log's address to its event. The reader sets the range.
pub fn verifier_filter(oracle: Address, bridge: Address) -> Filter {
    Filter::new().address(vec![oracle, bridge]).topic0(vec![
        DataForwardedFilter::signature(),
        SubmittedFilter::signature(),
        MintedFilter::signature(),
        OracleSetFilter::signature(),
        NimiqBridgeAddressSetFilter::signature(),
        NimiqNetworkIdSetFilter::signature(),
        LockParserSetFilter::signature(),
        OwnershipTransferStartedFilter::signature(),
        OwnershipTransferredFilter::signature(),
        OwnerChangedFilter::signature(),
        HeaderFormatSetFilter::signature(),
    ])
}

/// A lock's history-tree leaf, `blake2b(u64be(1) ++ historic transaction)`: what a mint proves,
/// and what its `Minted` log names.
pub fn lock_leaf(historic_transaction: &[u8]) -> Blake2bHash {
    Blake2bHasher::default().digest(&[&1u64.to_be_bytes()[..], historic_transaction].concat())
}

/// Both oracles' ring rule: writing `value` over a slot holding `before` leaves
/// `H(before ++ value)`.
pub fn ring_write(before: &Blake2bHash, value: &Blake2bHash) -> Blake2bHash {
    Blake2bHasher::default().digest(&[before.as_bytes(), value.as_bytes()].concat())
}

/// The lock-direction golden vectors (`evm/vectors-gen/`).
#[cfg(test)]
pub(crate) mod lock_vectors {
    use serde_json::Value;

    pub fn history_proofs() -> Value {
        serde_json::from_str(include_str!(
            "../../../evm/bridge/tests/vectors/history-proofs.json"
        ))
        .unwrap()
    }

    pub fn rpc_history_proof() -> Value {
        serde_json::from_str(include_str!(
            "../../../evm/bridge/tests/vectors/rpc-history-proof.json"
        ))
        .unwrap()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use ethers::{abi::Token, utils::id};
    use tokio::sync::Mutex;

    use super::{
        forwarder::vectors::{bytes, hash},
        lock_vectors, *,
    };
    use crate::sim_evm::{spawn_mock_node, SimCall, SimChain};

    const BRIDGE: Address = H160([4u8; 20]);
    const ORACLE: Address = H160([3u8; 20]);

    /// A node on which `BRIDGE` answers `calls`, each a view's signature and its return value.
    async fn node(calls: &[(&str, SimCall)], fail: bool) -> Arc<Provider<Http>> {
        let mut chain = SimChain::new(10);
        for (signature, call) in calls {
            let selector: [u8; 4] = id(signature);
            chain.calls.insert((BRIDGE, selector), call.clone());
        }
        chain.calls_fail = fail;
        let url = spawn_mock_node(Arc::new(Mutex::new(chain))).await;
        Arc::new(Provider::<Http>::try_from(url).unwrap())
    }

    fn returns(token: Token) -> SimCall {
        SimCall::Returns(ethers::abi::encode(&[token]))
    }

    /// The views of a bridge wired to `ORACLE`, Nimiq bridge `[2; 20]` and network 5.
    fn wired_bridge() -> Vec<(&'static str, SimCall)> {
        vec![
            ("oracle()", returns(Token::Address(ORACLE))),
            (
                "nimiqBridgeAddress()",
                returns(Token::Address(H160([2u8; 20]))),
            ),
            ("nimiqNetworkId()", returns(Token::Uint(5.into()))),
        ]
    }

    async fn read_wiring(provider: Arc<Provider<Http>>) -> anyhow::Result<BridgeWiring> {
        let bridge = EvmBridgeContract::new(BRIDGE, provider);
        BridgeWiring::read(&bridge, BlockNumber::Latest.into()).await
    }

    #[tokio::test]
    async fn the_wiring_is_read_from_the_bridges_views() {
        let wiring = read_wiring(node(&wired_bridge(), false).await)
            .await
            .unwrap();
        assert_eq!(
            wiring,
            BridgeWiring {
                oracle: ORACLE,
                nimiq_bridge: nimiq_keys::Address::from([2u8; 20]),
                nimiq_network_id: 5,
            }
        );
    }

    #[tokio::test]
    async fn an_address_that_does_not_answer_a_bridges_views_halts() {
        // Another contract, such as the oracle, answers no data; a bridge without a view reverts.
        let mut reverts = wired_bridge();
        reverts[2].1 = SimCall::Reverts;
        for calls in [Vec::new(), reverts] {
            let error = read_wiring(node(&calls, false).await).await.unwrap_err();
            assert!(Halt::caused(&error), "{error:#}");
            assert!(
                format!("{error:#}").contains("holds no EvmBridge"),
                "{error:#}"
            );
        }
    }

    #[tokio::test]
    async fn a_node_that_fails_the_calls_is_retried() {
        let error = read_wiring(node(&wired_bridge(), true).await)
            .await
            .unwrap_err();
        assert!(!Halt::caused(&error), "{error:#}");
    }

    #[tokio::test]
    async fn an_oracle_without_a_view_answers_none() {
        let view = |provider| {
            let oracle = EvmOracleContract::new(BRIDGE, provider);
            async move { optional_view(oracle.header_interval(), "header interval").await }
        };
        let interval = [("headerInterval()", returns(Token::Uint(60.into())))];
        assert_eq!(view(node(&interval, false).await).await.unwrap(), Some(60));
        assert_eq!(view(node(&[], false).await).await.unwrap(), None);
        let reverts = [("headerInterval()", SimCall::Reverts)];
        assert_eq!(view(node(&reverts, false).await).await.unwrap(), None);

        let error = view(node(&interval, true).await).await.unwrap_err();
        assert!(!Halt::caused(&error), "{error:#}");
    }

    #[test]
    fn verifier_filter_is_scoped_to_the_oracle_and_the_bridge() {
        let (oracle, bridge) = (Address::from([5u8; 20]), Address::from([7u8; 20]));
        let filter = verifier_filter(oracle, bridge);

        assert_eq!(
            filter.address,
            Some(ValueOrArray::Array(vec![oracle, bridge]))
        );
        let topics = [
            DataForwardedFilter::signature(),
            SubmittedFilter::signature(),
            MintedFilter::signature(),
            OracleSetFilter::signature(),
            NimiqBridgeAddressSetFilter::signature(),
            NimiqNetworkIdSetFilter::signature(),
            LockParserSetFilter::signature(),
            OwnershipTransferStartedFilter::signature(),
            OwnershipTransferredFilter::signature(),
            OwnerChangedFilter::signature(),
            HeaderFormatSetFilter::signature(),
        ];
        assert_eq!(
            filter.topics[0],
            Some(ValueOrArray::Array(topics.map(Some).to_vec()))
        );
        assert!(filter.topics[1..].iter().all(Option::is_none));
    }

    /// Every topic the verifier filters on is the signature of an event the contracts emit, as
    /// their ABIs record it: the tool's copies, which its tests hold to the compiled contracts. A
    /// topic of an event declared wrong here would match no log, and its changes would pass unseen.
    #[test]
    fn the_verifier_filters_on_the_contracts_own_events() {
        let abi = |json| serde_json::from_str::<ethers::abi::Abi>(json).unwrap();
        let bridge = abi(include_str!(
            "../../../python-bridge-tool/abis/EvmBridge.json"
        ));
        let oracle = abi(include_str!(
            "../../../python-bridge-tool/abis/EvmOracle.json"
        ));
        let topic = |abi: &ethers::abi::Abi, name| abi.event(name).unwrap().signature();
        let emitted = [
            topic(&oracle, "DataForwarded"),
            topic(&oracle, "Submitted"),
            topic(&bridge, "Minted"),
            topic(&bridge, "OracleSet"),
            topic(&bridge, "NimiqBridgeAddressSet"),
            topic(&bridge, "NimiqNetworkIdSet"),
            topic(&bridge, "LockParserSet"),
            topic(&bridge, "OwnershipTransferStarted"),
            topic(&bridge, "OwnershipTransferred"),
            topic(&oracle, "OwnerChanged"),
            topic(&oracle, "HeaderFormatSet"),
        ];
        assert_eq!(
            topic(&oracle, "OwnershipTransferStarted"),
            topic(&bridge, "OwnershipTransferStarted")
        );
        let filter = verifier_filter(Address::zero(), Address::zero());
        assert_eq!(
            filter.topics[0],
            Some(ValueOrArray::Array(emitted.map(Some).to_vec()))
        );
    }

    #[test]
    fn lock_leaves_agree_with_the_vectors() {
        let vectors = lock_vectors::history_proofs();
        let transactions = vectors["historicTransactions"].as_array().unwrap();
        let wallet_locks = vectors["walletLocks"]["locks"].as_array().unwrap();
        for transaction in transactions.iter().chain(wallet_locks) {
            assert_eq!(
                lock_leaf(&bytes(&transaction["serialized"])),
                hash(&transaction["leafHash"])
            );
        }
    }
}
