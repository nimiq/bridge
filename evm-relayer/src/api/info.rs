//! `GET /info`: the bridge the relayer serves, on both chains, so that users and apps can find its
//! contracts.

use std::{sync::Arc, time::Duration};

use actix_web::{
    error::ErrorServiceUnavailable,
    get,
    web::{Data, Json},
};
use anyhow::{bail, Context, Result};
use ethers::{
    providers::{Http, Middleware, Provider},
    types::{Address as EthAddress, BlockNumber},
    utils::to_checksum,
};
use nimiq_keys::Address;
use nimiq_primitives::networks::NetworkId;
use serde::{Serialize, Serializer};
use tokio::{sync::watch, time::sleep};
use tracing::{error, info, warn};

use crate::{
    contracts::{optional_view, oracle_view, BridgeWiring, EvmBridgeContract, EvmOracleContract},
    halt::Halt,
    Config, EvmToNimiqConfig, NimiqToEvmConfig,
};

/// The configured part of what `GET /info` serves; the rest is read from the chains.
#[derive(Debug, Clone)]
pub(crate) struct InfoConfig {
    /// The EVM node the chain ID and the contracts are read from.
    pub(crate) evm_rpc_url: String,
    /// The EVM oracle `GET /info` serves: the one the headers are submitted to or, without that
    /// worker, the one the burns are read from.
    pub(crate) evm_oracle: EthAddress,
    /// The EVM oracle of each worker that runs, by the setting that names it. A configured EVM
    /// bridge must use each: it mints against its own oracle only, and forwards burns to it only.
    pub(crate) worker_oracles: Vec<(&'static str, EthAddress)>,
    /// `evm_bridge_address`.
    pub(crate) evm_bridge: Option<EthAddress>,
    /// The configured Nimiq bridge, as `Config::nimiq_bridge_address` finds it.
    pub(crate) nimiq_bridge: Option<Address>,
    /// `nimiq_oracle_address`.
    pub(crate) nimiq_oracle: Option<Address>,
    /// The network the EVM->Nimiq worker updates the Nimiq oracle on, if that worker runs.
    pub(crate) network: Option<NetworkId>,
    /// How long to wait between reads of the EVM chain: the polling interval of the worker whose
    /// oracle is served.
    pub(crate) interval: Duration,
}

impl InfoConfig {
    /// Takes the EVM node and oracles from the workers' settings, so that `GET /info` names the
    /// oracle they use. Refuses a configuration that runs neither worker.
    pub(crate) fn new(
        config: &Config,
        evm_to_nimiq: Option<&EvmToNimiqConfig>,
        nimiq_to_evm: Option<&NimiqToEvmConfig>,
    ) -> Result<Self> {
        let (evm_rpc_url, evm_oracle, interval) = match (nimiq_to_evm, evm_to_nimiq) {
            (Some(n2e), _) => (
                &n2e.evm_rpc_url,
                n2e.evm_oracle_address,
                n2e.polling_interval,
            ),
            (None, Some(e2n)) => (
                &e2n.evm_rpc_url,
                e2n.evm_oracle_address,
                e2n.polling_interval,
            ),
            (None, None) => bail!(
                "At least one relay direction must be enabled (evm_to_nimiq.enabled or \
                 nimiq_to_evm.enabled)"
            ),
        };
        let worker_oracles = nimiq_to_evm
            .map(|n2e| ("nimiq_to_evm.evm_oracle_address", n2e.evm_oracle_address))
            .into_iter()
            .chain(
                evm_to_nimiq.map(|e2n| ("evm_to_nimiq.evm_oracle_address", e2n.evm_oracle_address)),
            )
            .collect();
        let evm_bridge = config
            .evm_bridge_address
            .as_deref()
            .map(str::parse::<EthAddress>)
            .transpose()
            .context("Invalid evm_bridge_address")?;
        Ok(InfoConfig {
            evm_rpc_url: evm_rpc_url.clone(),
            evm_oracle,
            worker_oracles,
            evm_bridge,
            nimiq_bridge: config.nimiq_bridge_address()?,
            nimiq_oracle: config.nimiq_oracle_address.clone(),
            network: evm_to_nimiq.map(|e2n| e2n.network_id),
            interval,
        })
    }
}

/// The bridge the relayer serves, as `GET /info` answers it: EVM addresses checksummed, Nimiq ones
/// user-friendly, and `null` for an address not configured.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct BridgeInfo {
    pub(crate) evm: EvmInfo,
    pub(crate) nimiq: NimiqInfo,
}

/// The bridge's EVM side.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct EvmInfo {
    /// The EVM chain's ID, as its node reports it.
    pub(crate) chain_id: u64,
    /// The EVM bridge, the wNIM token users mint and burn, if configured.
    #[serde(serialize_with = "checksummed_or_null")]
    pub(crate) bridge: Option<EthAddress>,
    /// The EVM oracle.
    #[serde(serialize_with = "checksummed")]
    pub(crate) oracle: EthAddress,
    /// The Nimiq blocks from one header the EVM oracle stores to the next, a whole number of
    /// batches that divides the epoch: a batch if it stores every macro block, an epoch if only
    /// the election blocks. A lock mints once the oracle stores the first of those at or after
    /// it. `None` for an older oracle, which does not say.
    pub(crate) header_interval: Option<u32>,
}

/// The bridge's Nimiq side.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct NimiqInfo {
    /// The Nimiq network the EVM oracle stores headers of.
    pub(crate) network: NetworkId,
    /// The Nimiq bridge users lock NIM in: the one the EVM bridge names or, without an EVM bridge,
    /// the configured one.
    pub(crate) bridge: Option<Address>,
    /// The Nimiq oracle, if configured.
    pub(crate) oracle: Option<Address>,
}

fn checksummed<S: Serializer>(address: &EthAddress, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&to_checksum(address, None))
}

fn checksummed_or_null<S: Serializer>(
    address: &Option<EthAddress>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match address {
        Some(address) => checksummed(address, serializer),
        None => serializer.serialize_none(),
    }
}

impl BridgeInfo {
    /// Reads the EVM chain ID, the EVM oracle's network and header interval and, with an EVM
    /// bridge configured, the bridge's wiring. Halts on an address that holds no `EvmOracle`, as
    /// the Nimiq->EVM worker would, and on contracts that do not belong together.
    pub(crate) async fn read(config: &InfoConfig, provider: Arc<Provider<Http>>) -> Result<Self> {
        let chain_id = provider
            .get_chainid()
            .await
            .context("Failed to fetch the EVM chain ID")?
            .as_u64();
        let oracle = EvmOracleContract::new(config.evm_oracle, Arc::clone(&provider));
        let network_id = oracle_view(oracle.network_id(), "network ID").await?;
        let header_interval = optional_view(oracle.header_interval(), "header interval").await?;
        let network = NetworkId::try_from(network_id).map_err(|_| {
            Halt::Miswired(format!(
                "the EVM oracle {:?} stores headers of network ID {network_id}, which is no \
                 Nimiq network",
                config.evm_oracle
            ))
        })?;
        let info = BridgeInfo {
            evm: EvmInfo {
                chain_id,
                bridge: config.evm_bridge,
                oracle: config.evm_oracle,
                header_interval,
            },
            nimiq: NimiqInfo {
                network,
                bridge: config.nimiq_bridge.clone(),
                oracle: config.nimiq_oracle.clone(),
            },
        };
        info.check_network(config.network)?;
        match config.evm_bridge {
            Some(address) => {
                let bridge = EvmBridgeContract::new(address, provider);
                info.wired(
                    config,
                    &BridgeWiring::read(&bridge, BlockNumber::Latest.into()).await?,
                )
            }
            None => Ok(info),
        }
    }

    /// Refuses a configured `network` other than the one the EVM oracle stores headers of, since
    /// the Nimiq oracle served beside it is on the configured one.
    fn check_network(&self, configured: Option<NetworkId>) -> Result<()> {
        match configured {
            Some(network) if network != self.nimiq.network => Err(Halt::Miswired(format!(
                "the configured network is {network}, but the EVM oracle {:?} stores headers of {}",
                self.evm.oracle, self.nimiq.network
            ))
            .into()),
            _ => Ok(()),
        }
    }

    /// The bridge as the EVM bridge's `wiring` has it, which names the Nimiq bridge served. Refuses
    /// an EVM bridge that names no Nimiq bridge, or is wired to another EVM oracle than a worker's,
    /// another network than the EVM oracle's, or another Nimiq bridge than a configured one: users
    /// would send their funds to a bridge that does not use the contracts served beside it.
    fn wired(&self, config: &InfoConfig, wiring: &BridgeWiring) -> Result<BridgeInfo> {
        let Some(bridge) = self.evm.bridge else {
            return Ok(self.clone());
        };
        let refuse = |reason: String| -> Result<BridgeInfo> {
            Err(Halt::Miswired(format!("evm_bridge_address {bridge:?} {reason}")).into())
        };
        if wiring.nimiq_bridge == Address::from([0u8; 20]) {
            return refuse("names no Nimiq bridge, so it mints and burns nothing".to_string());
        }
        for (setting, oracle) in &config.worker_oracles {
            if wiring.oracle != *oracle {
                return refuse(format!(
                    "uses the EVM oracle {:?}, not the {setting} {oracle:?}",
                    wiring.oracle
                ));
            }
        }
        if wiring.nimiq_network_id != self.nimiq.network as u8 {
            return refuse(format!(
                "bridges to Nimiq network ID {}, but the EVM oracle stores headers of {} ({})",
                wiring.nimiq_network_id, self.nimiq.network, self.nimiq.network as u8
            ));
        }
        if let Some(configured) = &config.nimiq_bridge {
            if wiring.nimiq_bridge != *configured {
                return refuse(format!(
                    "bridges to the Nimiq bridge {}, not the configured {}",
                    wiring.nimiq_bridge.to_user_friendly_address(),
                    configured.to_user_friendly_address()
                ));
            }
        }
        Ok(BridgeInfo {
            nimiq: NimiqInfo {
                bridge: Some(wiring.nimiq_bridge.clone()),
                ..self.nimiq.clone()
            },
            ..self.clone()
        })
    }

    /// The answer to `GET /info`, for the logs.
    pub(crate) fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }
}

/// What `GET /info` answers: the bridge, or why it is not served.
pub(crate) type Served = Result<BridgeInfo, String>;

/// Keeps `served` up to date with the EVM bridge's wiring, which its owner can change while the
/// relayer runs: reads it every `config.interval`, and applies it to `info`, the bridge as read at
/// start. While the wiring is refused, `GET /info` answers why instead of the bridge. A read that
/// fails leaves the last answer. Without an EVM bridge there is nothing to read.
pub(crate) async fn watch_wiring(
    config: InfoConfig,
    provider: Arc<Provider<Http>>,
    info: BridgeInfo,
    served: watch::Sender<Served>,
) {
    let Some(address) = config.evm_bridge else {
        return;
    };
    let bridge = EvmBridgeContract::new(address, provider);
    loop {
        sleep(config.interval).await;
        let next = match BridgeWiring::read(&bridge, BlockNumber::Latest.into()).await {
            Ok(wiring) => info.wired(&config, &wiring),
            // An answer that is no wiring is refused as a wrong one is.
            Err(error) if Halt::caused(&error) => Err(error),
            Err(error) => {
                warn!(
                    error = format!("{error:#}"),
                    "Failed to read the EVM bridge's wiring again for GET /info"
                );
                continue;
            }
        };
        serve(&served, next);
    }
}

/// Makes `next` the answer to `GET /info`, and logs when that changes.
fn serve(served: &watch::Sender<Served>, next: Result<BridgeInfo>) {
    let next = next.map_err(|error| format!("{error:#}"));
    served.send_if_modified(|current| {
        if *current == next {
            return false;
        }
        match &next {
            Ok(info) => {
                info!(info = %info.to_json(), "GET /info serves the EVM bridge's new wiring")
            }
            Err(reason) => error!(
                reason,
                "GET /info stops serving the bridge, whose owner rewired it: reconfigure the \
                 relayer and restart it"
            ),
        }
        *current = next;
        true
    });
}

#[get("/info")]
pub async fn get_info(
    served: Data<watch::Receiver<Served>>,
) -> actix_web::Result<Json<BridgeInfo>> {
    match &*served.borrow() {
        Ok(info) => Ok(Json(info.clone())),
        Err(reason) => Err(ErrorServiceUnavailable(reason.clone())),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use actix_web::{
        http::StatusCode,
        test::{self, TestRequest},
        App,
    };
    use serde_json::{json, Value};

    use super::*;

    const EVM_BRIDGE: &str = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
    const EVM_ORACLE: &str = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512";

    /// A bridge on Ethereum Sepolia whose oracle stores only election blocks, every address
    /// configured.
    pub(crate) fn sepolia() -> BridgeInfo {
        BridgeInfo {
            evm: EvmInfo {
                chain_id: 11_155_111,
                bridge: Some(EVM_BRIDGE.parse().unwrap()),
                oracle: EVM_ORACLE.parse().unwrap(),
                header_interval: Some(43_200),
            },
            nimiq: NimiqInfo {
                network: NetworkId::TestAlbatross,
                bridge: Some(Address::from([2u8; 20])),
                oracle: Some(Address::from([1u8; 20])),
            },
        }
    }

    /// What `sepolia()` is read with: both workers on its EVM oracle, and its Nimiq bridge
    /// configured.
    fn sepolia_config() -> InfoConfig {
        let info = sepolia();
        InfoConfig {
            evm_rpc_url: "http://localhost:8545".to_string(),
            evm_oracle: info.evm.oracle,
            worker_oracles: vec![
                ("nimiq_to_evm.evm_oracle_address", info.evm.oracle),
                ("evm_to_nimiq.evm_oracle_address", info.evm.oracle),
            ],
            evm_bridge: info.evm.bridge,
            nimiq_bridge: info.nimiq.bridge,
            nimiq_oracle: info.nimiq.oracle,
            network: Some(info.nimiq.network),
            interval: Duration::from_secs(5),
        }
    }

    /// The wiring of `sepolia()`'s EVM bridge.
    fn wiring() -> BridgeWiring {
        let info = sepolia();
        BridgeWiring {
            oracle: info.evm.oracle,
            nimiq_bridge: info.nimiq.bridge.unwrap(),
            nimiq_network_id: info.nimiq.network as u8,
        }
    }

    fn to_value(info: &BridgeInfo) -> Value {
        serde_json::to_value(info).unwrap()
    }

    #[test]
    fn info_names_the_contracts_on_both_chains() {
        assert_eq!(
            to_value(&sepolia()),
            json!({
                "evm": {
                    "chain_id": 11_155_111,
                    "bridge": EVM_BRIDGE,
                    "oracle": EVM_ORACLE,
                    "header_interval": 43_200,
                },
                "nimiq": {
                    "network": "TestAlbatross",
                    "bridge": Address::from([2u8; 20]).to_user_friendly_address(),
                    "oracle": Address::from([1u8; 20]).to_user_friendly_address(),
                },
            })
        );
    }

    #[test]
    fn what_is_not_configured_or_known_is_null() {
        let info = sepolia();
        let info = BridgeInfo {
            evm: EvmInfo {
                bridge: None,
                header_interval: None,
                ..info.evm
            },
            nimiq: NimiqInfo {
                bridge: None,
                oracle: None,
                ..info.nimiq
            },
        };
        let json = to_value(&info);
        assert_eq!(json["evm"]["bridge"], Value::Null);
        assert_eq!(json["evm"]["header_interval"], Value::Null);
        assert_eq!(json["nimiq"]["bridge"], Value::Null);
        assert_eq!(json["nimiq"]["oracle"], Value::Null);
        assert_eq!(json["evm"]["oracle"], EVM_ORACLE);
    }

    #[test]
    fn the_configured_network_must_be_the_one_the_oracle_stores() {
        let info = sepolia();
        assert!(info.check_network(None).is_ok());
        assert!(info.check_network(Some(NetworkId::TestAlbatross)).is_ok());
        let error = info
            .check_network(Some(NetworkId::MainAlbatross))
            .unwrap_err();
        assert!(Halt::caused(&error), "{error:#}");
        assert!(
            error
                .to_string()
                .contains("stores headers of TestAlbatross"),
            "{error}"
        );
    }

    /// Refuses `wiring` with a `Halt` whose message has `expected`.
    fn refused(config: &InfoConfig, wiring: &BridgeWiring, expected: &str) {
        let error = sepolia().wired(config, wiring).unwrap_err();
        assert!(Halt::caused(&error), "{error:#}");
        assert!(format!("{error:#}").contains(expected), "{error:#}");
    }

    #[test]
    fn the_evm_bridge_must_use_every_workers_oracle() {
        let config = sepolia_config();
        assert_eq!(sepolia().wired(&config, &wiring()).unwrap(), sepolia());

        let another_oracle = BridgeWiring {
            oracle: EthAddress::repeat_byte(9),
            ..wiring()
        };
        refused(
            &config,
            &another_oracle,
            "not the nimiq_to_evm.evm_oracle_address",
        );

        // The burn worker reads another oracle, which the bridge forwards no burns to.
        let burns_elsewhere = InfoConfig {
            worker_oracles: vec![
                ("nimiq_to_evm.evm_oracle_address", config.evm_oracle),
                (
                    "evm_to_nimiq.evm_oracle_address",
                    EthAddress::repeat_byte(9),
                ),
            ],
            ..sepolia_config()
        };
        refused(
            &burns_elsewhere,
            &wiring(),
            "not the evm_to_nimiq.evm_oracle_address",
        );
    }

    #[test]
    fn the_evm_bridge_must_bridge_to_the_network_and_the_configured_nimiq_bridge() {
        let config = sepolia_config();
        let another_network = BridgeWiring {
            nimiq_network_id: NetworkId::MainAlbatross as u8,
            ..wiring()
        };
        refused(&config, &another_network, "network ID 24");

        let another_nimiq_bridge = BridgeWiring {
            nimiq_bridge: Address::from([3u8; 20]),
            ..wiring()
        };
        refused(
            &config,
            &another_nimiq_bridge,
            "bridges to the Nimiq bridge",
        );

        // The bridge mints and burns nothing without one, so there is no Nimiq bridge to serve.
        let unconfigured = InfoConfig {
            nimiq_bridge: None,
            ..sepolia_config()
        };
        let no_nimiq_bridge = BridgeWiring {
            nimiq_bridge: Address::from([0u8; 20]),
            ..wiring()
        };
        refused(&unconfigured, &no_nimiq_bridge, "names no Nimiq bridge");
    }

    #[test]
    fn the_evm_bridges_nimiq_bridge_is_served() {
        // Without a configured Nimiq bridge there is none to disagree with, and the EVM bridge's is
        // served.
        let unconfigured = InfoConfig {
            nimiq_bridge: None,
            ..sepolia_config()
        };
        let info = BridgeInfo {
            nimiq: NimiqInfo {
                bridge: None,
                ..sepolia().nimiq
            },
            ..sepolia()
        };
        let other = Address::from([3u8; 20]);
        let wired = info
            .wired(
                &unconfigured,
                &BridgeWiring {
                    nimiq_bridge: other.clone(),
                    ..wiring()
                },
            )
            .unwrap();
        assert_eq!(wired.nimiq.bridge, Some(other));

        // Without an EVM bridge, there is no wiring.
        let no_bridge = BridgeInfo {
            evm: EvmInfo {
                bridge: None,
                ..info.evm.clone()
            },
            ..info
        };
        let another_oracle = BridgeWiring {
            oracle: EthAddress::repeat_byte(9),
            ..wiring()
        };
        assert_eq!(
            no_bridge.wired(&unconfigured, &another_oracle).unwrap(),
            no_bridge
        );
    }

    #[test]
    fn a_rewired_bridge_is_not_served_until_it_is_wired_back() {
        let config = sepolia_config();
        let (served, mut serving) = watch::channel(Ok(sepolia()));
        let rewired = BridgeWiring {
            nimiq_bridge: Address::from([3u8; 20]),
            ..wiring()
        };

        serve(&served, sepolia().wired(&config, &rewired));
        let reason = serving.borrow().clone().unwrap_err();
        assert!(reason.contains("bridges to the Nimiq bridge"), "{reason}");

        serve(&served, sepolia().wired(&config, &wiring()));
        assert_eq!(*serving.borrow(), Ok(sepolia()));

        // An unchanged answer is not sent again.
        serving.mark_unchanged();
        serve(&served, sepolia().wired(&config, &wiring()));
        assert!(!serving.has_changed().unwrap());
    }

    #[actix_web::test]
    async fn info_answers_503_while_the_bridge_is_not_served() {
        let (served, serving) = watch::channel(Ok(sepolia()));
        let app =
            test::init_service(App::new().app_data(Data::new(serving)).service(get_info)).await;

        let response = test::call_service(&app, TestRequest::get().uri("/info").to_request()).await;
        assert_eq!(response.status(), StatusCode::OK);
        let body: Value = test::read_body_json(response).await;
        assert_eq!(body, to_value(&sepolia()));

        served.send_modify(|current| *current = Err("rewired".to_string()));
        let response = test::call_service(&app, TestRequest::get().uri("/info").to_request()).await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(test::read_body(response).await, "rewired");
    }

    /// Both workers, each with its own EVM oracle, to see which one `GET /info` names.
    const BOTH_WORKERS: &str = r#"
        evm_rpc_url = "http://localhost:8545"
        nimiq_rpc_url = "http://localhost:8648"
        nimiq_oracle_address = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"
        evm_bridge_address = "0x5FbDB2315678afecb367f032d93F642f64180aa3"

        [evm_to_nimiq]
        enabled = true
        nimiq_oracle_private_key = "0000000000000000000000000000000000000000000000000000000000000000"
        evm_oracle_address = "0x0000000000000000000000000000000000000001"
        network = "test-albatross"

        [nimiq_to_evm]
        enabled = true
        evm_oracle_address = "0x0000000000000000000000000000000000000002"
        evm_private_key = "0000000000000000000000000000000000000000000000000000000000000001"
        nimiq_bridge_address = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"
    "#;

    #[test]
    fn info_names_the_oracle_the_headers_go_to() {
        let config: Config = toml::from_str(BOTH_WORKERS).unwrap();
        let e2n = EvmToNimiqConfig::from_config(&config).unwrap();
        let n2e = NimiqToEvmConfig::from_config(&config).unwrap();
        let header_oracle = (
            "nimiq_to_evm.evm_oracle_address",
            EthAddress::from_low_u64_be(2),
        );
        let burn_oracle = (
            "evm_to_nimiq.evm_oracle_address",
            EthAddress::from_low_u64_be(1),
        );

        let info = InfoConfig::new(&config, Some(&e2n), Some(&n2e)).unwrap();
        assert_eq!(info.evm_oracle, header_oracle.1);
        assert_eq!(info.worker_oracles, vec![header_oracle, burn_oracle]);
        assert_eq!(info.evm_bridge, Some(EVM_BRIDGE.parse().unwrap()));
        assert_eq!(info.nimiq_bridge, config.nimiq_bridge_address().unwrap());
        assert_eq!(info.network, Some(NetworkId::TestAlbatross));
        assert_eq!(info.interval, n2e.polling_interval);

        // Without the header worker, the one the burns are read from.
        let info = InfoConfig::new(&config, Some(&e2n), None).unwrap();
        assert_eq!(info.evm_oracle, burn_oracle.1);
        assert_eq!(info.worker_oracles, vec![burn_oracle]);
        assert_eq!(info.interval, e2n.polling_interval);
        // Without the burn worker, no network is configured to check.
        let info = InfoConfig::new(&config, None, Some(&n2e)).unwrap();
        assert_eq!(info.network, None);

        let error = InfoConfig::new(&config, None, None).unwrap_err();
        assert!(
            error.to_string().contains("At least one relay direction"),
            "{error}"
        );
    }

    #[test]
    fn an_invalid_evm_bridge_address_is_refused() {
        let mut config: Config = toml::from_str(BOTH_WORKERS).unwrap();
        let n2e = NimiqToEvmConfig::from_config(&config).unwrap();
        config.evm_bridge_address = Some("0x1234".to_string());
        let error = InfoConfig::new(&config, None, Some(&n2e)).unwrap_err();
        assert!(
            error.to_string().contains("Invalid evm_bridge_address"),
            "{error}"
        );
    }

    #[test]
    fn two_different_configured_nimiq_bridges_are_refused() {
        let mut config: Config = toml::from_str(BOTH_WORKERS).unwrap();
        let n2e = NimiqToEvmConfig::from_config(&config).unwrap();
        config.oracle_verifier.nimiq_bridge_address =
            config.nimiq_to_evm.nimiq_bridge_address.clone();
        assert!(InfoConfig::new(&config, None, Some(&n2e)).is_ok());

        config.oracle_verifier.nimiq_bridge_address = Some(Address::from([3u8; 20]));
        let error = InfoConfig::new(&config, None, Some(&n2e)).unwrap_err();
        assert!(
            error.to_string().contains("different Nimiq bridges"),
            "{error}"
        );
    }
}
