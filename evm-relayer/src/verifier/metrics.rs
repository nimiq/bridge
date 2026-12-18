//! The verifier's metrics while it watches: what its rounds found, in Prometheus's text format, and
//! the HTTP endpoint that serves them.

use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write,
    net::SocketAddr,
};

use actix_web::{get, web::Data, App, HttpResponse, HttpServer};
use anyhow::{Context, Result};
use tokio::sync::watch;
use tracing::info;

/// A check the verifier runs every round.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Check {
    BridgeWiring,
    LockParsers,
    HeaderFormats,
    EvmConfiguration,
    EvmOracleLogs,
    EvmOracleHeaders,
    NimiqOracleOwner,
    NimiqOracle,
    WrappedSupply,
    LockLiveness,
    MintBacking,
}

impl Check {
    /// Every check, so that one a round could not run shows as incomplete instead of missing.
    pub const ALL: [Check; 11] = [
        Check::BridgeWiring,
        Check::LockParsers,
        Check::HeaderFormats,
        Check::EvmConfiguration,
        Check::EvmOracleLogs,
        Check::EvmOracleHeaders,
        Check::NimiqOracleOwner,
        Check::NimiqOracle,
        Check::WrappedSupply,
        Check::LockLiveness,
        Check::MintBacking,
    ];

    /// The check's name, in the log and as the `check` label.
    pub fn name(self) -> &'static str {
        match self {
            Check::BridgeWiring => "bridge wiring",
            Check::LockParsers => "lock parsers",
            Check::HeaderFormats => "header formats",
            Check::EvmConfiguration => "EVM configuration",
            Check::EvmOracleLogs => "EVM oracle logs",
            Check::EvmOracleHeaders => "EVM oracle headers",
            Check::NimiqOracleOwner => "Nimiq oracle owner",
            Check::NimiqOracle => "Nimiq oracle",
            Check::WrappedSupply => "wrapped supply",
            Check::LockLiveness => "lock liveness",
            Check::MintBacking => "mint backing",
        }
    }

    /// The label of the check's series.
    fn label(self) -> Label {
        Some(("check", self.name()))
    }
}

/// Something the verifier reports without alarming.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Warning {
    /// A version the EVM oracle has the format of, not active yet, that the bridge has no lock
    /// parser for.
    UpcomingLockParser,
    /// A contract whose owner nominated an account that can take it over.
    NominatedOwner,
    /// A Nimiq oracle root over fewer records than an earlier one covered.
    ShrunkRoot,
    /// A Nimiq oracle finding that someone has reviewed, so it no longer alarms.
    ReviewedFinding,
    /// A lock that can never mint, as its destination has minted its nonce.
    UsedNonce,
}

impl Warning {
    /// Every kind of warning.
    pub const ALL: [Warning; 5] = [
        Warning::UpcomingLockParser,
        Warning::NominatedOwner,
        Warning::ShrunkRoot,
        Warning::ReviewedFinding,
        Warning::UsedNonce,
    ];

    /// The warning's name, as the `kind` label.
    pub fn name(self) -> &'static str {
        match self {
            Warning::UpcomingLockParser => "missing upcoming lock parser",
            Warning::NominatedOwner => "nominated owner",
            Warning::ShrunkRoot => "shrunk Nimiq oracle root",
            Warning::ReviewedFinding => "reviewed Nimiq oracle finding",
            Warning::UsedNonce => "used lock nonce",
        }
    }

    /// The label of the warning's series.
    fn label(self) -> Label {
        Some(("kind", self.name()))
    }
}

/// How a check ended in a round that ran it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CheckResult {
    /// How many things it found that need a human: any is an alarm.
    pub findings: u64,
    /// How many things it was shown but could not judge, such as a stored header whose block the
    /// Nimiq node has pruned. They do not make it incomplete, as some nodes never can judge them.
    pub unverified: u64,
    /// No error cut it short, and it was shown everything there is to judge.
    pub complete: bool,
}

/// The two sides of invariant I1, read together.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Supply {
    /// The wNIM in circulation, in luna.
    pub wrapped_luna: u128,
    /// The NIM the Nimiq bridge holds, in luna.
    pub bridge_balance_luna: u64,
}

/// What the metrics show: the last round, and the findings of earlier ones that no later one could
/// clear.
#[derive(Debug, Default)]
pub struct Metrics {
    /// How many things each check that has come to a conclusion since the process started found:
    /// any is an alarm. A check that could not complete can add to them but not take from them, so
    /// an unreachable node clears no alarm.
    findings: BTreeMap<Check, u64>,
    /// The last round, if one has finished.
    last_round: Option<LastRound>,
}

/// What the metrics show of the last round alone.
#[derive(Debug)]
struct LastRound {
    /// The checks that completed.
    completed: BTreeSet<Check>,
    /// How many things each check that ran could not judge.
    unverified: BTreeMap<Check, u64>,
    /// How many warnings of each kind it gave, for the kinds it read what they are judged by.
    warnings: BTreeMap<Warning, u64>,
    /// Every check completed, and so did every read.
    complete: bool,
    /// When it finished, in seconds since the Unix epoch.
    finished_at: u64,
    /// The supply, if it could be read.
    supply: Option<Supply>,
}

impl Metrics {
    /// Takes in a round that finished at `finished_at`, in seconds since the Unix epoch: how each
    /// check it ran ended, how many `warnings` of each kind it looked for it gave, whether anything
    /// in it `failed`, and the supply, if it could be read.
    pub fn record_round(
        &mut self,
        checks: &BTreeMap<Check, CheckResult>,
        warnings: &BTreeMap<Warning, u64>,
        failed: bool,
        supply: Option<Supply>,
        finished_at: u64,
    ) {
        for (&check, result) in checks {
            if result.complete {
                self.findings.insert(check, result.findings);
            } else if result.findings > 0 {
                let findings = self.findings.entry(check).or_default();
                *findings = result.findings.max(*findings);
            }
        }
        let completed: BTreeSet<Check> = checks
            .iter()
            .filter(|(_, result)| result.complete)
            .map(|(&check, _)| check)
            .collect();
        self.last_round = Some(LastRound {
            complete: !failed && completed.len() == Check::ALL.len(),
            completed,
            unverified: checks
                .iter()
                .map(|(&check, result)| (check, result.unverified))
                .collect(),
            warnings: warnings.clone(),
            finished_at,
            supply,
        });
    }

    /// The metrics in Prometheus's text format: none until a round has finished.
    pub fn render(&self) -> String {
        let mut text = String::new();
        let Some(round) = &self.last_round else {
            return text;
        };
        gauge(
            &mut text,
            "oracle_verifier_alarm",
            "Whether any check alarms: 1 needs a human.",
            [(
                None,
                self.findings.values().any(|&findings| findings > 0).into(),
            )],
        );
        gauge(
            &mut text,
            "oracle_verifier_check_alarm",
            "Whether the check alarmed when it last came to a conclusion.",
            self.findings
                .iter()
                .map(|(check, &findings)| (check.label(), (findings > 0).into())),
        );
        gauge(
            &mut text,
            "oracle_verifier_check_findings",
            "How many things the check alarmed on when it last came to a conclusion.",
            self.findings
                .iter()
                .map(|(check, &findings)| (check.label(), findings.into())),
        );
        gauge(
            &mut text,
            "oracle_verifier_round_complete",
            "Whether the last round could complete every check.",
            [(None, round.complete.into())],
        );
        gauge(
            &mut text,
            "oracle_verifier_check_complete",
            "Whether the last round could complete the check.",
            Check::ALL.map(|check| (check.label(), round.completed.contains(&check).into())),
        );
        gauge(
            &mut text,
            "oracle_verifier_check_unverified",
            "How many things the check could not judge in the last round.",
            round
                .unverified
                .iter()
                .map(|(check, &unverified)| (check.label(), unverified.into())),
        );
        gauge(
            &mut text,
            "oracle_verifier_warnings",
            "How many things the last round reported without alarming.",
            round
                .warnings
                .iter()
                .map(|(warning, &count)| (warning.label(), count.into())),
        );
        gauge(
            &mut text,
            "oracle_verifier_last_round_timestamp_seconds",
            "When the last round finished.",
            [(None, round.finished_at.into())],
        );
        if let Some(supply) = round.supply {
            gauge(
                &mut text,
                "oracle_verifier_wrapped_supply_luna",
                "The wNIM in circulation, in luna.",
                [(None, supply.wrapped_luna)],
            );
            gauge(
                &mut text,
                "oracle_verifier_bridge_balance_luna",
                "The NIM the Nimiq bridge holds, in luna.",
                [(None, supply.bridge_balance_luna.into())],
            );
        }
        text
    }
}

/// The name and value of a series' label, or `None` for a metric of one series.
type Label = Option<(&'static str, &'static str)>;

/// Appends the gauge `name` to `text`, with the value of each of its series.
fn gauge(
    text: &mut String,
    name: &str,
    help: &str,
    values: impl IntoIterator<Item = (Label, u128)>,
) {
    let _ = writeln!(text, "# HELP {name} {help}\n# TYPE {name} gauge");
    for (label, value) in values {
        let _ = match label {
            Some((key, label)) => writeln!(text, "{name}{{{key}=\"{label}\"}} {value}"),
            None => writeln!(text, "{name} {value}"),
        };
    }
}

/// The metrics as the last round left them.
#[get("/metrics")]
async fn get_metrics(rendered: Data<watch::Receiver<String>>) -> HttpResponse {
    HttpResponse::Ok()
        .content_type("text/plain; version=0.0.4; charset=utf-8")
        .body(rendered.borrow().clone())
}

/// Serves the metrics in `rendered` at `GET /metrics` on `address`, for as long as the process
/// runs.
pub fn serve_metrics(address: SocketAddr, rendered: watch::Receiver<String>) -> Result<()> {
    let rendered = Data::new(rendered);
    let server =
        HttpServer::new(move || App::new().app_data(rendered.clone()).service(get_metrics))
            .workers(1)
            // Actix would take SIGTERM and SIGINT to stop this server only, and leave the process
            // running.
            .disable_signals()
            .bind(address)
            .with_context(|| format!("failed to serve the metrics on {address}"))?
            .run();
    tokio::spawn(server);
    info!(%address, "Serving the metrics at GET /metrics");
    Ok(())
}

#[cfg(test)]
mod tests {
    use actix_web::test::{self, TestRequest};

    use super::*;

    const CLEAN: CheckResult = CheckResult {
        findings: 0,
        unverified: 0,
        complete: true,
    };
    const ALARM: CheckResult = CheckResult {
        findings: 1,
        ..CLEAN
    };
    const CUT_SHORT: CheckResult = CheckResult {
        complete: false,
        ..CLEAN
    };
    const NO_WARNINGS: &BTreeMap<Warning, u64> = &BTreeMap::new();

    /// A round in which every check ended clean, but for those in `others`.
    fn round(others: &[(Check, CheckResult)]) -> BTreeMap<Check, CheckResult> {
        let mut checks = BTreeMap::from(Check::ALL.map(|check| (check, CLEAN)));
        checks.extend(others.iter().copied());
        checks
    }

    /// The value of the line of `metrics` that starts with `series`, if there is one.
    fn value(metrics: &Metrics, series: &str) -> Option<String> {
        metrics
            .render()
            .lines()
            .find_map(|line| line.strip_prefix(series)?.strip_prefix(' '))
            .map(str::to_string)
    }

    fn is(metrics: &Metrics, series: &str, expected: &str) {
        assert_eq!(
            value(metrics, series).as_deref(),
            Some(expected),
            "{series}"
        );
    }

    #[test]
    fn every_check_and_warning_has_its_own_name() {
        assert_eq!(BTreeSet::from(Check::ALL).len(), Check::ALL.len());
        assert_eq!(
            BTreeSet::from(Check::ALL.map(Check::name)).len(),
            Check::ALL.len()
        );
        assert_eq!(
            BTreeSet::from(Warning::ALL.map(Warning::name)).len(),
            Warning::ALL.len()
        );
    }

    #[test]
    fn a_clean_round_reads_as_one() {
        let mut metrics = Metrics::default();
        assert_eq!(metrics.render(), "", "no round has finished");

        let supply = Supply {
            wrapped_luna: 1_500_000,
            bridge_balance_luna: 2_500_000,
        };
        metrics.record_round(
            &round(&[]),
            &BTreeMap::from(Warning::ALL.map(|warning| (warning, 0))),
            false,
            Some(supply),
            1_800_000_000,
        );

        is(&metrics, "oracle_verifier_alarm", "0");
        is(&metrics, "oracle_verifier_round_complete", "1");
        is(
            &metrics,
            "oracle_verifier_last_round_timestamp_seconds",
            "1800000000",
        );
        is(&metrics, "oracle_verifier_wrapped_supply_luna", "1500000");
        is(&metrics, "oracle_verifier_bridge_balance_luna", "2500000");
        for check in Check::ALL {
            let labels = format!("{{check=\"{}\"}}", check.name());
            for (metric, expected) in [
                ("alarm", "0"),
                ("findings", "0"),
                ("complete", "1"),
                ("unverified", "0"),
            ] {
                is(
                    &metrics,
                    &format!("oracle_verifier_check_{metric}{labels}"),
                    expected,
                );
            }
        }
        for warning in Warning::ALL {
            let labels = format!("{{kind=\"{}\"}}", warning.name());
            is(&metrics, &format!("oracle_verifier_warnings{labels}"), "0");
        }
        assert!(metrics.render().starts_with(
            "# HELP oracle_verifier_alarm Whether any check alarms: 1 needs a human.\n\
             # TYPE oracle_verifier_alarm gauge\n\
             oracle_verifier_alarm 0\n"
        ));
    }

    /// Otherwise whoever can cut the verifier off from a node could clear the alarm.
    #[test]
    fn only_a_completed_check_clears_its_alarm() {
        let backing = "oracle_verifier_check_alarm{check=\"mint backing\"}";
        let mut metrics = Metrics::default();
        metrics.record_round(
            &round(&[(Check::MintBacking, ALARM)]),
            NO_WARNINGS,
            false,
            None,
            1,
        );
        is(&metrics, "oracle_verifier_alarm", "1");
        is(&metrics, backing, "1");
        is(&metrics, "oracle_verifier_round_complete", "1");

        // Cut short, and then not run at all.
        metrics.record_round(
            &round(&[(Check::MintBacking, CUT_SHORT)]),
            NO_WARNINGS,
            true,
            None,
            2,
        );
        is(&metrics, "oracle_verifier_alarm", "1");
        is(&metrics, backing, "1");
        metrics.record_round(&BTreeMap::new(), NO_WARNINGS, true, None, 3);
        is(&metrics, "oracle_verifier_alarm", "1");
        is(&metrics, backing, "1");
        is(&metrics, "oracle_verifier_round_complete", "0");

        metrics.record_round(&round(&[]), NO_WARNINGS, false, None, 4);
        is(&metrics, "oracle_verifier_alarm", "0");
        is(&metrics, backing, "0");
    }

    #[test]
    fn an_alarm_survives_the_error_that_cut_its_check_short() {
        let cut_short = CheckResult {
            findings: 1,
            ..CUT_SHORT
        };
        let mut metrics = Metrics::default();
        metrics.record_round(
            &round(&[(Check::EvmOracleHeaders, cut_short)]),
            NO_WARNINGS,
            true,
            None,
            1,
        );
        is(&metrics, "oracle_verifier_alarm", "1");
        is(&metrics, "oracle_verifier_round_complete", "0");
    }

    /// Otherwise a second fabricated root would look like the first, and a node that goes away
    /// like one of them explained.
    #[test]
    fn a_new_finding_shows_behind_an_old_one_and_only_a_completed_check_takes_one_away() {
        let series = "oracle_verifier_check_findings{check=\"Nimiq oracle\"}";
        let mut metrics = Metrics::default();
        for (findings, complete, expected) in [
            (1, true, "1"),
            (2, true, "2"),
            (1, false, "2"),
            (0, false, "2"),
            (3, false, "3"),
            (1, true, "1"),
            (0, true, "0"),
        ] {
            let result = CheckResult {
                findings,
                complete,
                ..CLEAN
            };
            metrics.record_round(
                &round(&[(Check::NimiqOracle, result)]),
                NO_WARNINGS,
                !complete,
                None,
                1,
            );
            is(&metrics, series, expected);
            let alarm = if expected == "0" { "0" } else { "1" };
            is(&metrics, "oracle_verifier_alarm", alarm);
        }
    }

    /// What a check could not judge neither alarms nor makes it incomplete, so it has to show by
    /// itself. A restarted verifier sees a fabricated header like this once its block is pruned.
    #[test]
    fn what_a_check_could_not_judge_shows_next_to_a_clean_round() {
        let headers = "oracle_verifier_check_unverified{check=\"EVM oracle headers\"}";
        let unchecked = CheckResult {
            unverified: 7,
            ..CLEAN
        };
        let mut metrics = Metrics::default();
        metrics.record_round(
            &round(&[(Check::EvmOracleHeaders, unchecked)]),
            NO_WARNINGS,
            false,
            None,
            1,
        );
        is(&metrics, headers, "7");
        is(&metrics, "oracle_verifier_alarm", "0");
        is(&metrics, "oracle_verifier_round_complete", "1");

        // A check that did not run has judged nothing: an old count, or a 0, would look current.
        let mut checks = round(&[]);
        checks.remove(&Check::EvmOracleHeaders);
        metrics.record_round(&checks, NO_WARNINGS, true, None, 2);
        assert_eq!(value(&metrics, headers), None);
    }

    #[test]
    fn the_warnings_are_those_of_the_last_round() {
        let nominated = "oracle_verifier_warnings{kind=\"nominated owner\"}";
        let mut metrics = Metrics::default();
        let warnings = BTreeMap::from([(Warning::NominatedOwner, 2)]);
        metrics.record_round(&round(&[]), &warnings, false, None, 1);
        is(&metrics, nominated, "2");
        is(&metrics, "oracle_verifier_alarm", "0");

        metrics.record_round(&round(&[]), NO_WARNINGS, true, None, 2);
        assert_eq!(value(&metrics, nominated), None, "the owners were not read");
    }

    #[test]
    fn a_check_without_a_conclusion_is_incomplete_and_not_clean() {
        let mut checks = round(&[(Check::LockLiveness, CUT_SHORT)]);
        checks.remove(&Check::NimiqOracle);
        let mut metrics = Metrics::default();
        metrics.record_round(&checks, NO_WARNINGS, false, None, 1);

        is(&metrics, "oracle_verifier_round_complete", "0");
        for check in ["lock liveness", "Nimiq oracle"] {
            let labels = format!("{{check=\"{check}\"}}");
            is(
                &metrics,
                &format!("oracle_verifier_check_complete{labels}"),
                "0",
            );
            assert_eq!(
                value(&metrics, &format!("oracle_verifier_check_alarm{labels}")),
                None,
                "{check} has not judged anything yet"
            );
        }
    }

    #[test]
    fn a_failed_read_or_an_unread_supply_does_not_pass_for_a_whole_round() {
        let supply = Supply {
            wrapped_luna: 1,
            bridge_balance_luna: 2,
        };
        let mut metrics = Metrics::default();
        metrics.record_round(&round(&[]), NO_WARNINGS, false, Some(supply), 1);
        metrics.record_round(&round(&[]), NO_WARNINGS, true, None, 2);

        is(&metrics, "oracle_verifier_round_complete", "0");
        // An old value would look like a current one.
        assert_eq!(value(&metrics, "oracle_verifier_wrapped_supply_luna"), None);
        assert_eq!(value(&metrics, "oracle_verifier_bridge_balance_luna"), None);
    }

    #[actix_web::test]
    async fn the_endpoint_serves_the_last_round() {
        let mut metrics = Metrics::default();
        let (rendered, serving) = watch::channel(metrics.render());
        let app =
            test::init_service(App::new().app_data(Data::new(serving)).service(get_metrics)).await;
        let get = || TestRequest::get().uri("/metrics").to_request();

        let response = test::call_service(&app, get()).await;
        assert!(response.status().is_success());
        assert_eq!(
            response.headers().get("content-type").unwrap(),
            "text/plain; version=0.0.4; charset=utf-8"
        );
        assert!(test::read_body(response).await.is_empty());

        metrics.record_round(&round(&[]), NO_WARNINGS, false, None, 1);
        rendered.send_replace(metrics.render());
        let body = test::call_and_read_body(&app, get()).await;
        assert_eq!(body, metrics.render());
    }
}
