//! `oracle-attest` — test fixture: attest an arbitrary root on the Nimiq oracle, or hand the
//! oracle to another owner.
//!
//! The bridge trusts each oracle owner by design; nothing on chain stops one from attesting a
//! fabricated root. This fixture *is* that compromised owner. It signs an oracle `Update` with the
//! configured oracle key — the exact primitive the honest relayer uses — so an end-to-end test can
//! post a root no real burn produced and prove the blast radius is bounded and detectable (Y-14).
//! Or it signs a `ChangeOwner`, so a test can take the oracle from under a running relayer.
//!
//! It is not part of the relayer runtime and is never started with the stack; the harness invokes
//! it on demand:
//!
//! ```text
//! oracle-attest --config config.toml --root <64-hex>
//! oracle-attest --config config.toml --new-owner <NQ address>
//! ```
//!
//! Read-write by intent (it moves oracle state), but it touches nothing but the oracle, and only
//! via an owner-signed transaction. Exits 0 once the transaction is confirmed, non-zero otherwise.

use std::{path::PathBuf, process::ExitCode, time::Duration};

use anyhow::{anyhow, Context, Result};
use clap::{Args, Parser};
use evm_relayer::{
    attest_oracle_root, hand_over_oracle, load_config, oracle_transaction_wait, Config,
};
use nimiq_hash::Blake2bHash;
use nimiq_keys::{Address, KeyPair, PrivateKey};
use nimiq_serde::Deserialize as _;
use url::Url;

struct Settings {
    nimiq_rpc_url: Url,
    oracle_address: nimiq_keys::Address,
    key_pair: KeyPair,
    network_id: nimiq_primitives::networks::NetworkId,
    retry_count: u32,
    wait_per_attempt: Duration,
}

/// Pull just the oracle-attestation inputs out of the shared config, honouring the same
/// top-level-then-`evm_to_nimiq` fallback and defaults the relayer uses for these fields.
fn settings_from_config(config: Config) -> Result<Settings> {
    let e2n = &config.evm_to_nimiq;

    let nimiq_rpc_url = config
        .nimiq_rpc_url
        .clone()
        .ok_or_else(|| anyhow!("nimiq_rpc_url is required"))?
        .parse::<Url>()
        .context("Invalid nimiq_rpc_url")?;

    let oracle_address = config
        .nimiq_oracle_address
        .clone()
        .ok_or_else(|| anyhow!("nimiq_oracle_address is required"))?;

    let network_id = config
        .network
        .or(e2n.network)
        .ok_or_else(|| anyhow!("network is required"))?;

    let key_hex = config
        .nimiq_oracle_private_key
        .clone()
        .or_else(|| e2n.nimiq_oracle_private_key.clone())
        .ok_or_else(|| anyhow!("nimiq_oracle_private_key is required"))?;
    let key_bytes = hex::decode(key_hex.trim_start_matches("0x")).context("Invalid private key")?;
    let private_key = PrivateKey::from_bytes(&key_bytes).context("Bad oracle private key")?;

    Ok(Settings {
        nimiq_rpc_url,
        oracle_address,
        key_pair: KeyPair::from(private_key),
        network_id,
        retry_count: config
            .oracle_transaction_retry_count
            .or(e2n.oracle_transaction_retry_count)
            .unwrap_or(1),
        wait_per_attempt: oracle_transaction_wait(&config)?,
    })
}

fn parse_root(hex_root: &str) -> Result<Blake2bHash, String> {
    let bytes = hex::decode(hex_root.trim_start_matches("0x"))
        .map_err(|error| format!("root must be hex: {error}"))?;
    Blake2bHash::deserialize_from_vec(&bytes)
        .map_err(|error| format!("root must be 32 bytes: {error}"))
}

fn parse_address(address: &str) -> Result<Address, String> {
    Address::from_user_friendly_address(address)
        .map_err(|error| format!("not a Nimiq address: {error}"))
}

/// Test fixture: attest an arbitrary root on the Nimiq oracle as its owner, or hand the oracle to
/// another owner.
#[derive(Parser)]
#[command(name = "oracle-attest", version)]
struct Cli {
    #[arg(short, long, value_name = "CONFIG_FILE")]
    config: PathBuf,
    #[command(flatten)]
    operation: Operation,
}

/// What to sign as the oracle's owner: one of the two.
#[derive(Args)]
#[group(required = true, multiple = false)]
struct Operation {
    /// 32-byte Blake2b root to attest, hex
    #[arg(short, long, value_name = "HEX32", value_parser = parse_root)]
    root: Option<Blake2bHash>,
    /// Address to hand the oracle to
    #[arg(long, value_name = "NQ_ADDRESS", value_parser = parse_address)]
    new_owner: Option<Address>,
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let result = async {
        let settings = settings_from_config(load_config(&cli.config)?)?;
        match cli.operation {
            Operation {
                root: Some(root), ..
            } => {
                attest_oracle_root(
                    &settings.nimiq_rpc_url,
                    settings.oracle_address,
                    &settings.key_pair,
                    root.clone(),
                    settings.network_id,
                    settings.retry_count,
                    settings.wait_per_attempt,
                )
                .await?;
                Ok(format!("attested {root}"))
            }
            Operation {
                new_owner: Some(new_owner),
                ..
            } => {
                hand_over_oracle(
                    &settings.nimiq_rpc_url,
                    settings.oracle_address,
                    &settings.key_pair,
                    new_owner.clone(),
                    settings.network_id,
                    settings.retry_count,
                    settings.wait_per_attempt,
                )
                .await?;
                Ok(format!("handed the oracle to {new_owner}"))
            }
            Operation { .. } => unreachable!("the group requires one"),
        }
    }
    .await;

    match result {
        Ok(done) => {
            println!("{done}");
            ExitCode::SUCCESS
        }
        Err::<_, anyhow::Error>(error) => {
            eprintln!("{error:#}");
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use evm_relayer::DEFAULT_ORACLE_TRANSACTION_WAIT;
    use nimiq_keys::Address;
    use nimiq_primitives::networks::NetworkId;
    use nimiq_utils::Sensitive;

    use super::*;

    fn config() -> Config {
        Config {
            nimiq_rpc_url: Some("ws://localhost:8648/ws".to_string()),
            nimiq_oracle_address: Some(Address::from([1u8; 20])),
            nimiq_oracle_private_key: Some(Sensitive("01".repeat(32))),
            network: Some(NetworkId::UnitAlbatross),
            ..Config::default()
        }
    }

    /// The retry count and the wait come from where the relayer takes them: the top level, then
    /// `evm_to_nimiq`, then one resubmission and the default wait.
    #[test]
    fn retries_and_wait_follow_the_relayers_fallback() {
        let settings = settings_from_config(config()).unwrap();
        assert_eq!(
            (settings.retry_count, settings.wait_per_attempt),
            (1, DEFAULT_ORACLE_TRANSACTION_WAIT)
        );

        let mut config = config();
        config.evm_to_nimiq.oracle_transaction_retry_count = Some(2);
        config.evm_to_nimiq.oracle_transaction_wait_secs = Some(90);
        let settings = settings_from_config(config.clone()).unwrap();
        assert_eq!(
            (settings.retry_count, settings.wait_per_attempt),
            (2, Duration::from_secs(90))
        );

        config.oracle_transaction_retry_count = Some(3);
        config.oracle_transaction_wait_secs = Some(120);
        let settings = settings_from_config(config).unwrap();
        assert_eq!(
            (settings.retry_count, settings.wait_per_attempt),
            (3, Duration::from_secs(120))
        );
    }
}
