use std::{env, fs};

use evm_relayer::run_app;
use serde::Deserialize;
use tracing::error;
use tracing_subscriber::EnvFilter;

#[derive(Deserialize)]
struct LoggingConfig {
    log_level: Option<String>,
}

fn init_logging() {
    // Determine log level / filter specification
    // Precedence:
    // 1. RUST_LOG environment variable
    // 2. log_level from config file (if provided)
    // 3. Default to "info"
    let spec = if let Ok(spec) = env::var("RUST_LOG") {
        spec
    } else {
        // Try to locate the config file path from CLI args (-c/--config)
        let mut args = env::args();
        let mut config_path: Option<String> = None;
        while let Some(arg) = args.next() {
            if arg == "--config" || arg == "-c" {
                config_path = args.next();
                break;
            }
        }

        config_path
            .and_then(|path| fs::read_to_string(path).ok())
            .and_then(|content| toml::from_str::<LoggingConfig>(&content).ok())
            .and_then(|logging_cfg| logging_cfg.log_level)
            .unwrap_or_else(|| "info".to_string())
    };

    let filter = EnvFilter::try_new(&spec).unwrap_or_else(|_| EnvFilter::new("info"));

    tracing_subscriber::fmt().with_env_filter(filter).init();
}

// Plain tokio, not actix's System: an API worker thread exiting alongside
// process::exit can wake a LocalSet task from its TLS destructors and abort.
#[tokio::main(flavor = "current_thread")]
async fn main() {
    // Initialize tracing
    init_logging();

    let exit_code = match run_app().await {
        Ok(_) => 0,
        Err(e) => {
            error!(error = format!("{e:#}"), "Error");
            1
        }
    };
    std::process::exit(exit_code);
}
