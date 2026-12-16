//! The relayer's HTTP API: authentication, CORS and the server, shared by its endpoints.

use std::sync::{Arc, Mutex};

use actix_cors::Cors;
use actix_web::{
    dev::ServiceRequest,
    middleware,
    web::{Data, ServiceConfig},
    App, HttpServer,
};
use actix_web_httpauth::{extractors::basic::BasicAuth, middleware::HttpAuthentication};
use anyhow::Result;
use nimiq_database::mdbx::MdbxDatabase;
use nimiq_utils::Sensitive;
use subtle::ConstantTimeEq;
use tokio::sync::watch;
use tracing::info;

use self::{
    info::{get_info, Served},
    proof::{get_merkle_proof, get_merkle_root},
    relay_status::get_relay_status,
};
use crate::contracts::RecordTree;
pub mod info;
pub mod proof;
pub mod relay_status;

/// What the API serves from: the database the relay workers write, whichever of them run.
pub struct ApiState {
    /// The relay workers' database.
    pub db: MdbxDatabase,
    /// The stored records' tree, kept between requests.
    pub(crate) records: Mutex<RecordTree>,
}

impl ApiState {
    pub fn new(db: MdbxDatabase) -> Self {
        ApiState {
            db,
            records: Mutex::default(),
        }
    }
}

/// API configuration for authentication and CORS
#[derive(Debug, Clone)]
pub(crate) struct ApiConfig {
    pub(crate) username: Option<String>,
    pub(crate) password: Option<Sensitive<String>>,
    pub(crate) cors_origins: Option<String>,
}

impl ApiConfig {
    /// Whether requests must authenticate: only with both a username and a password.
    fn auth_enabled(&self) -> bool {
        self.username.is_some() && self.password.is_some()
    }
}

/// Validator function for Basic Authentication
async fn basic_auth_validator(
    req: ServiceRequest,
    credentials: BasicAuth,
) -> Result<ServiceRequest, (actix_web::Error, ServiceRequest)> {
    // Get ApiConfig from app data
    let api_config = match req.app_data::<Data<ApiConfig>>() {
        Some(config) => config,
        None => {
            return Err((
                actix_web::error::ErrorInternalServerError("ApiConfig not found"),
                req,
            ));
        }
    };

    let (expected_user, expected_pass) =
        match (api_config.username.as_ref(), api_config.password.as_ref()) {
            (Some(user), Some(pass)) => (user, pass),
            _ => {
                return Err((
                    actix_web::error::ErrorInternalServerError(
                        "Authentication not properly configured",
                    ),
                    req,
                ));
            }
        };

    let username = credentials.user_id();
    let password = match credentials.password() {
        Some(pwd) => pwd,
        None => {
            return Err((
                actix_web::error::ErrorUnauthorized("Password required"),
                req,
            ));
        }
    };

    // Constant time in the contents; only the lengths can leak. `&` checks both, so the time
    // does not tell which one was wrong.
    let valid = username.as_bytes().ct_eq(expected_user.as_bytes())
        & password.as_bytes().ct_eq(expected_pass.0.as_bytes());
    if !bool::from(valid) {
        return Err((
            actix_web::error::ErrorUnauthorized("Invalid credentials"),
            req,
        ));
    }

    Ok(req)
}

/// Every route the API serves, all read-only.
fn routes(cfg: &mut ServiceConfig) {
    cfg.service(get_merkle_proof)
        .service(get_merkle_root)
        .service(get_relay_status)
        .service(get_info);
}

pub(crate) async fn start_api_server(
    bind_address: &str,
    port: u16,
    state: Arc<ApiState>,
    info: watch::Receiver<Served>,
    api_config: Arc<ApiConfig>,
) -> Result<actix_web::dev::ServerHandle> {
    let state_data = Data::from(state);
    let info_data = Data::new(info);
    let api_config_data = Data::from(api_config);

    info!(
        bind_address = bind_address,
        port = port,
        auth_enabled = api_config_data.auth_enabled(),
        cors_enabled = true,
        "API server started"
    );

    let cors_origins_clone = api_config_data.cors_origins.clone();

    let server = HttpServer::new(move || {
        // Rebuild CORS in the closure since it doesn't implement Clone
        let cors = if let Some(ref origins) = cors_origins_clone {
            if origins.trim() == "*" {
                Cors::permissive()
            } else {
                let mut cors = Cors::default()
                    .allowed_methods(vec!["GET", "OPTIONS"])
                    .allow_any_header()
                    .supports_credentials();
                for origin in origins.split(',') {
                    let origin = origin.trim();
                    if !origin.is_empty() {
                        cors = cors.allowed_origin(origin);
                    }
                }
                cors
            }
        } else {
            Cors::permissive()
        };

        App::new()
            .app_data(state_data.clone())
            .app_data(info_data.clone())
            .app_data(api_config_data.clone())
            .wrap(cors)
            .wrap(middleware::Logger::default())
            .wrap(middleware::Condition::new(
                api_config_data.auth_enabled(),
                HttpAuthentication::basic(basic_auth_validator),
            ))
            .configure(routes)
    })
    .bind(format!("{}:{}", bind_address, port))?
    .run();

    let handle = server.handle();
    tokio::task::spawn(server);
    Ok(handle)
}

#[cfg(test)]
mod tests {
    use actix_web::{
        http::{Method, StatusCode},
        test::{self, TestRequest},
        web, FromRequest, HttpResponse,
    };
    use actix_web_httpauth::headers::authorization::{Authorization, Basic};
    use nimiq_database::traits::Database;

    use super::*;
    use crate::{
        create_record_tables, DeepReorgAlarmTable, EvmBlockCursorTable, EvmFinalityProgressTable,
        MerkleRootTable, NimiqRelayProgressTable,
    };

    const USER: &str = "relayer";
    const PASS: &str = "open sesame";

    /// Runs the validator on a request carrying `credentials`, configured with `USER` and `PASS`.
    async fn validate(credentials: Basic) -> Result<(), StatusCode> {
        let config = ApiConfig {
            username: Some(USER.into()),
            password: Some(Sensitive(PASS.into())),
            cors_origins: None,
        };
        let req = TestRequest::default()
            .app_data(Data::new(config))
            .insert_header(Authorization::from(credentials))
            .to_srv_request();
        let credentials = BasicAuth::extract(req.request()).await.unwrap();
        basic_auth_validator(req, credentials)
            .await
            .map(drop)
            .map_err(|(e, _)| e.as_response_error().status_code())
    }

    #[actix_web::test]
    async fn the_configured_credentials_pass() {
        assert_eq!(validate(Basic::new(USER, Some(PASS))).await, Ok(()));
    }

    #[actix_web::test]
    async fn a_wrong_password_is_refused() {
        // One character off at the same length, a prefix, an extension, and unrelated.
        for password in ["open sesamE", "open sesam", "open sesame!", "x"] {
            assert_eq!(
                validate(Basic::new(USER, Some(password))).await,
                Err(StatusCode::UNAUTHORIZED),
                "{password}"
            );
        }
    }

    #[actix_web::test]
    async fn a_wrong_username_is_refused() {
        assert_eq!(
            validate(Basic::new("relayeR", Some(PASS))).await,
            Err(StatusCode::UNAUTHORIZED)
        );
    }

    #[actix_web::test]
    async fn a_missing_password_is_refused() {
        assert_eq!(
            validate(Basic::new(USER, None::<&str>)).await,
            Err(StatusCode::UNAUTHORIZED)
        );
    }

    /// R-07: a request reaches a handler only if it is a GET to one of the four routes.
    #[actix_web::test]
    async fn serves_only_its_four_get_routes() {
        let temp_dir = tempfile::TempDir::new().unwrap();
        let db = MdbxDatabase::new(temp_dir.path(), Default::default()).unwrap();
        create_record_tables(&db);
        db.create_regular_table(&MerkleRootTable);
        db.create_regular_table(&NimiqRelayProgressTable);
        db.create_regular_table(&DeepReorgAlarmTable);
        db.create_regular_table(&EvmBlockCursorTable);
        db.create_regular_table(&EvmFinalityProgressTable);
        // Anything the routes do not take falls through to this.
        let unrouted = StatusCode::IM_A_TEAPOT;
        let app = test::init_service(
            App::new()
                .app_data(Data::new(ApiState::new(db)))
                .app_data(Data::new(
                    watch::channel::<Served>(Ok(info::tests::sepolia())).1,
                ))
                .configure(routes)
                .default_service(web::to(move || async move { HttpResponse::new(unrouted) })),
        )
        .await;

        let proof = format!("/proof/0x{}", "00".repeat(32));
        let served = [proof.as_str(), "/root", "/relay-status", "/info"];
        let others = [
            "/",
            "/proof",
            "/proof/",
            &format!("{proof}/x"),
            "/root/x",
            "/relay-status/x",
            "/info/x",
            "/roots",
            "/status",
            "/admin",
            "/config",
        ];
        let methods = [
            Method::GET,
            Method::HEAD,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
            Method::TRACE,
        ];
        for method in methods {
            for path in served.iter().chain(&others) {
                let req = TestRequest::default()
                    .method(method.clone())
                    .uri(path)
                    .to_request();
                let status = test::call_service(&app, req).await.status();
                let routed = method == Method::GET && served.contains(path);
                assert_eq!(status != unrouted, routed, "{method} {path}: {status}");
            }
        }
    }

    /// `GET /proof` takes the log index an answer starts at, and refuses one that is no number.
    #[actix_web::test]
    async fn a_proof_answer_starts_at_the_log_index_asked_for() {
        let temp_dir = tempfile::TempDir::new().unwrap();
        let db = MdbxDatabase::new(temp_dir.path(), Default::default()).unwrap();
        create_record_tables(&db);
        db.create_regular_table(&MerkleRootTable);
        let app = test::init_service(
            App::new()
                .app_data(Data::new(ApiState::new(db)))
                .configure(routes),
        )
        .await;

        let proof = format!("/proof/0x{}", "00".repeat(32));
        for (query, expected) in [
            ("", StatusCode::NOT_FOUND),
            ("?from_log_index=7", StatusCode::NOT_FOUND),
            ("?from_log_index=x", StatusCode::BAD_REQUEST),
        ] {
            let req = TestRequest::get()
                .uri(&format!("{proof}{query}"))
                .to_request();
            let status = test::call_service(&app, req).await.status();
            assert_eq!(status, expected, "{query}");
        }
    }
}
