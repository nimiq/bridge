//! Changes to the deployment's configuration: the bridge's wiring and lock parsers, the EVM
//! oracle's header formats, and who owns each contract.
//!
//! Every owner-only setter of the bridge and the EVM oracle, and every step of an ownership
//! transfer, leaves a log, and every change of the Nimiq oracle's owner is a `ChangeOwner`
//! transaction in its history. So each change is on chain however briefly it lasted, even one
//! undone before the next round reads the state. Each raises the alarm until someone has reviewed
//! it.

use ethers::{
    abi::{self, RawLog},
    contract::EthEvent,
    types::{Address, H256},
};
use nimiq_keys::Address as NimiqAddress;

use crate::contracts::{
    HeaderFormat, HeaderFormatSetFilter, LockParserSetFilter, NimiqBridgeAddressSetFilter,
    NimiqNetworkIdSetFilter, OracleSetFilter, OwnerChangedFilter, OwnershipTransferStartedFilter,
    OwnershipTransferredFilter,
};

/// One of the deployment's EVM contracts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EvmContract {
    /// The bridge, which mints and burns wNIM.
    Bridge,
    /// The oracle, which stores Nimiq macro headers and forwards burns.
    EvmOracle,
}

/// `address`, or `None` for the zero address, which the contracts use for none.
pub fn nonzero(address: Address) -> Option<Address> {
    (!address.is_zero()).then_some(address)
}

/// What a change to an EVM contract's configuration set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Change {
    /// The oracle the bridge mints against and forwards burns through.
    Oracle(Address),
    /// The Nimiq bridge whose locks the bridge mints and which its burns name, as an EVM address.
    NimiqBridge(Address),
    /// The Nimiq network whose locks the bridge mints.
    NimiqNetworkId(u8),
    /// The contract that reads a protocol version's locks.
    LockParser {
        /// The protocol version.
        version: u16,
        /// Its lock parser, or `None` if it has none from then on.
        parser: Option<Address>,
    },
    /// Where the EVM oracle reads a protocol version's header fields.
    HeaderFormat {
        /// The protocol version.
        version: u16,
        /// Its format.
        format: HeaderFormat,
    },
    /// A two-step ownership transfer started, or the bridge's owner withdrew its nomination.
    OwnerNominated {
        /// The contract the transfer is of.
        contract: EvmContract,
        /// The account that may accept it, or `None` when the nomination was withdrawn.
        nominee: Option<Address>,
    },
    /// The owner changed: at deployment, when a nominee accepted, or when the bridge's owner
    /// renounced it.
    OwnerChanged {
        /// The contract whose owner changed.
        contract: EvmContract,
        /// Its owner before, or `None` at deployment.
        from: Option<Address>,
        /// Its owner from then on, or `None` once the bridge's owner renounced it.
        to: Option<Address>,
    },
}

impl Change {
    /// The change the log `raw` of `contract` reports, if it reports one.
    pub fn from_log(contract: EvmContract, raw: &RawLog) -> Result<Option<Self>, abi::Error> {
        let Some(&topic) = raw.topics.first() else {
            return Ok(None);
        };
        let change = match contract {
            _ if topic == OwnershipTransferStartedFilter::signature() => Change::OwnerNominated {
                contract,
                nominee: nonzero(
                    <OwnershipTransferStartedFilter as EthEvent>::decode_log(raw)?.new_owner,
                ),
            },
            EvmContract::Bridge if topic == OracleSetFilter::signature() => {
                Change::Oracle(<OracleSetFilter as EthEvent>::decode_log(raw)?.oracle)
            }
            EvmContract::Bridge if topic == NimiqBridgeAddressSetFilter::signature() => {
                Change::NimiqBridge(
                    <NimiqBridgeAddressSetFilter as EthEvent>::decode_log(raw)?
                        .nimiq_bridge_address,
                )
            }
            EvmContract::Bridge if topic == NimiqNetworkIdSetFilter::signature() => {
                Change::NimiqNetworkId(
                    <NimiqNetworkIdSetFilter as EthEvent>::decode_log(raw)?.nimiq_network_id,
                )
            }
            EvmContract::Bridge if topic == LockParserSetFilter::signature() => {
                let event = <LockParserSetFilter as EthEvent>::decode_log(raw)?;
                Change::LockParser {
                    version: event.version,
                    parser: nonzero(event.parser),
                }
            }
            EvmContract::Bridge if topic == OwnershipTransferredFilter::signature() => {
                let event = <OwnershipTransferredFilter as EthEvent>::decode_log(raw)?;
                Change::OwnerChanged {
                    contract,
                    from: nonzero(event.previous_owner),
                    to: nonzero(event.new_owner),
                }
            }
            EvmContract::EvmOracle if topic == OwnerChangedFilter::signature() => {
                let event = <OwnerChangedFilter as EthEvent>::decode_log(raw)?;
                Change::OwnerChanged {
                    contract,
                    from: nonzero(event.old_owner),
                    to: nonzero(event.new_owner),
                }
            }
            EvmContract::EvmOracle if topic == HeaderFormatSetFilter::signature() => {
                let event = <HeaderFormatSetFilter as EthEvent>::decode_log(raw)?;
                Change::HeaderFormat {
                    version: event.version,
                    format: event.format.into(),
                }
            }
            _ => return Ok(None),
        };
        Ok(Some(change))
    }
}

/// A change to the bridge's or the EVM oracle's configuration, as its log reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvmChange {
    /// The EVM block it is in.
    pub block_number: u64,
    /// The transaction that made it.
    pub tx_hash: H256,
    /// What it set.
    pub change: Change,
}

/// A `ChangeOwner` of the Nimiq oracle, from its history.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NimiqOwnerChange {
    /// The Nimiq block it is in, if the node gave one.
    pub block_number: Option<u32>,
    /// The transaction that made it.
    pub tx_hash: String,
    /// The oracle's owner from then on.
    pub new_owner: NimiqAddress,
}

/// Whether a change in `block` has been reviewed: someone reviewed every change up to block
/// `reviewed`. A change in no known block has not been.
pub fn is_reviewed<B: PartialOrd>(block: Option<B>, reviewed: Option<B>) -> bool {
    matches!((block, reviewed), (Some(block), Some(reviewed)) if block <= reviewed)
}

#[cfg(test)]
mod tests {
    use ethers::abi::{encode, Token};

    use super::*;

    fn raw(topics: Vec<H256>, data: Vec<Token>) -> RawLog {
        RawLog {
            topics,
            data: encode(&data),
        }
    }

    fn topic(address: Address) -> H256 {
        H256::from(address)
    }

    #[test]
    fn every_setter_and_ownership_log_is_a_change() {
        let (a, b) = (Address::repeat_byte(0xA1), Address::repeat_byte(0xB2));
        let format = HeaderFormat {
            header_length: 371,
            block_number: 3,
            timestamp: 11,
            parent_election_hash: 51,
            state_root: 243,
            history_root: 307,
        };
        let format_tokens = vec![Token::Tuple(
            [371u16, 3, 11, 51, 243, 307]
                .map(|field| Token::Uint(field.into()))
                .to_vec(),
        )];
        let cases = [
            (
                EvmContract::Bridge,
                raw(vec![OracleSetFilter::signature(), topic(a)], vec![]),
                Change::Oracle(a),
            ),
            (
                EvmContract::Bridge,
                raw(
                    vec![NimiqBridgeAddressSetFilter::signature(), topic(a)],
                    vec![],
                ),
                Change::NimiqBridge(a),
            ),
            (
                EvmContract::Bridge,
                raw(
                    vec![NimiqNetworkIdSetFilter::signature()],
                    vec![Token::Uint(5.into())],
                ),
                Change::NimiqNetworkId(5),
            ),
            (
                EvmContract::Bridge,
                raw(
                    vec![LockParserSetFilter::signature(), H256::from_low_u64_be(3)],
                    vec![Token::Address(a)],
                ),
                Change::LockParser {
                    version: 3,
                    parser: Some(a),
                },
            ),
            (
                EvmContract::Bridge,
                raw(
                    vec![OwnershipTransferredFilter::signature(), topic(a), topic(b)],
                    vec![],
                ),
                Change::OwnerChanged {
                    contract: EvmContract::Bridge,
                    from: Some(a),
                    to: Some(b),
                },
            ),
            (
                EvmContract::EvmOracle,
                raw(
                    vec![OwnerChangedFilter::signature(), topic(a), topic(b)],
                    vec![],
                ),
                Change::OwnerChanged {
                    contract: EvmContract::EvmOracle,
                    from: Some(a),
                    to: Some(b),
                },
            ),
            (
                EvmContract::EvmOracle,
                raw(
                    vec![HeaderFormatSetFilter::signature(), H256::from_low_u64_be(3)],
                    format_tokens,
                ),
                Change::HeaderFormat { version: 3, format },
            ),
        ];
        for (contract, log, change) in cases {
            assert_eq!(Change::from_log(contract, &log).unwrap(), Some(change));
        }

        // Both contracts' nominations share one signature.
        for contract in [EvmContract::Bridge, EvmContract::EvmOracle] {
            let log = raw(
                vec![
                    OwnershipTransferStartedFilter::signature(),
                    topic(a),
                    topic(b),
                ],
                vec![],
            );
            assert_eq!(
                Change::from_log(contract, &log).unwrap(),
                Some(Change::OwnerNominated {
                    contract,
                    nominee: Some(b)
                })
            );
        }

        // The zero address is none: a deployment, a withdrawn nomination, a parser removed.
        let zero = Address::zero();
        let cases = [
            (
                EvmContract::EvmOracle,
                raw(
                    vec![OwnerChangedFilter::signature(), topic(zero), topic(a)],
                    vec![],
                ),
                Change::OwnerChanged {
                    contract: EvmContract::EvmOracle,
                    from: None,
                    to: Some(a),
                },
            ),
            (
                EvmContract::Bridge,
                raw(
                    vec![
                        OwnershipTransferStartedFilter::signature(),
                        topic(a),
                        topic(zero),
                    ],
                    vec![],
                ),
                Change::OwnerNominated {
                    contract: EvmContract::Bridge,
                    nominee: None,
                },
            ),
            (
                EvmContract::Bridge,
                raw(
                    vec![LockParserSetFilter::signature(), H256::from_low_u64_be(3)],
                    vec![Token::Address(zero)],
                ),
                Change::LockParser {
                    version: 3,
                    parser: None,
                },
            ),
        ];
        for (contract, log, change) in cases {
            assert_eq!(Change::from_log(contract, &log).unwrap(), Some(change));
        }
    }

    /// A log of one contract under the other's signature is not a change, as the verifier's filter
    /// passes both contracts' signatures for both addresses.
    #[test]
    fn a_log_under_the_other_contracts_signature_is_no_change() {
        let a = Address::repeat_byte(0xA1);
        let oracle_set = raw(vec![OracleSetFilter::signature(), topic(a)], vec![]);
        let owner_changed = raw(
            vec![OwnerChangedFilter::signature(), topic(a), topic(a)],
            vec![],
        );
        assert_eq!(
            Change::from_log(EvmContract::EvmOracle, &oracle_set).unwrap(),
            None
        );
        assert_eq!(
            Change::from_log(EvmContract::Bridge, &owner_changed).unwrap(),
            None
        );
    }

    #[test]
    fn a_change_is_reviewed_up_to_the_reviewed_block() {
        assert!(is_reviewed(Some(10), Some(10)));
        assert!(is_reviewed(Some(9), Some(10)));
        assert!(!is_reviewed(Some(11), Some(10)));
        // Nothing is reviewed until someone says so, and a change in no known block never is.
        assert!(!is_reviewed(Some(0), None));
        assert!(!is_reviewed(None, Some(10)));
    }
}
