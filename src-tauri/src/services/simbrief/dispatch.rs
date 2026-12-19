use chrono::{DateTime, SecondsFormat, Utc};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashSet,
    fs,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::sync::oneshot;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const SIMBRIEF_DISPATCH_LABEL: &str = "simbrief-dispatch";
const SIMBRIEF_DISPATCH_TIMEOUT_SECONDS: u64 = 300;
const SIMBRIEF_FETCH_RETRY_COUNT: usize = 120;
const SIMBRIEF_FETCH_RETRY_DELAY_SECONDS: u64 = 2;
const SIMBRIEF_CALLBACK_PAGE_CLOSE_DELAY_MS: u64 = 350;
const SIMBRIEF_CALLBACK_URL_BASE: &str = "http://127.0.0.1:43123/simbrief-callback";
const SIMBRIEF_SIGNING_SERVICE_URL: &str =
    "https://dva-simbrief-signer.foxtwomodels.workers.dev/simbrief/dispatch-url";
const SIMBRIEF_FETCH_URL: &str = "https://www.simbrief.com/api/xml.fetcher.php";
static NEXT_DISPATCH_SESSION: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimBriefDispatchPayload {
    pub flight_id: String,
    pub airline: String,
    pub flight_number: String,
    pub callsign: String,
    pub origin: String,
    pub destination: String,
    pub aircraft_type: String,
    #[serde(default)]
    pub units: String,
    pub departure_time_utc: String,
    #[serde(default)]
    pub departure_date: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub pilot_id: String,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimBriefPlanSummary {
    pub status: String,
    pub generated_at_utc: String,
    pub static_id: String,
    pub ofp_xml_id: String,
    pub aircraft_type: String,
    pub callsign: String,
    pub route: String,
    pub cruise_altitude: String,
    pub alternate: String,
    pub ete: String,
    pub block_fuel: String,
    pub pax: Option<i64>,
    pub ofp_url: String,
    pub pdf_url: String,
    pub route_points: Vec<SimBriefRoutePoint>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimBriefRoutePoint {
    pub ident: String,
    pub latitude: f64,
    pub longitude: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimBriefRefreshPayload {
    pub flight_id: String,
    pub static_id: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub pilot_id: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SimBriefDispatchSigningRequest {
    airline: String,
    flight_number: String,
    callsign: String,
    origin: String,
    destination: String,
    aircraft_type: String,
    units: String,
    departure_hour: String,
    departure_minute: String,
    #[serde(rename = "departure_date")]
    departure_date: String,
    static_id: String,
    output_page: String,
    pilot_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SimBriefDispatchSigningResponse {
    dispatch_url: String,
}

#[cfg(test)]
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimBriefAircraftTypeOption {
    pub code: String,
    pub name: String,
}

#[cfg(test)]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct SimBriefInputsList {
    types: Vec<SimBriefAircraftTypeOption>,
    planformats: Vec<String>,
}

#[derive(Default)]
pub struct SimBriefDispatchManager {
    active: Mutex<Option<ActiveSimBriefDispatch>>,
}

struct ActiveSimBriefDispatch {
    label: String,
    session_id: u64,
    sender: oneshot::Sender<Result<SimBriefPlanSummary, String>>,
    close_on_completion: bool,
}

impl SimBriefDispatchManager {
    fn begin(
        &self,
        label: String,
        session_id: u64,
        sender: oneshot::Sender<Result<SimBriefPlanSummary, String>>,
    ) -> Result<(), String> {
        let mut active = self
            .active
            .lock()
            .map_err(|_| "dispatch_failed: Unable to lock SimBrief dispatch state.".to_string())?;

        if active.is_some() {
            return Err("dispatch_failed: A SimBrief dispatch is already in progress.".into());
        }

        *active = Some(ActiveSimBriefDispatch {
            label,
            session_id,
            sender,
            close_on_completion: false,
        });
        Ok(())
    }

    fn mark_close_on_completion(&self, label: &str, session_id: u64) {
        if let Ok(mut active) = self.active.lock() {
            if let Some(session) = active.as_mut() {
                if session.label == label && session.session_id == session_id {
                    session.close_on_completion = true;
                }
            }
        }
    }

    fn should_treat_close_as_cancel(&self, label: &str, session_id: u64) -> bool {
        self.active
            .lock()
            .ok()
            .and_then(|active| {
                active.as_ref().map(|session| {
                    (
                        session.label == label && session.session_id == session_id,
                        session.close_on_completion,
                    )
                })
            })
            .map(|(matches_label, close_on_completion)| matches_label && !close_on_completion)
            .unwrap_or(false)
    }

    fn finish(
        &self,
        label: &str,
        session_id: u64,
        result: Result<SimBriefPlanSummary, String>,
    ) -> bool {
        let sender = self
            .active
            .lock()
            .ok()
            .and_then(|mut active| match active.take() {
                Some(session) if session.label == label && session.session_id == session_id => {
                    Some(session.sender)
                }
                Some(session) => {
                    *active = Some(session);
                    None
                }
                None => None,
            });

        if let Some(sender) = sender {
            let _ = sender.send(result);
            true
        } else {
            false
        }
    }
}

fn unix_timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn iso_now_utc() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true)
}

// Builds the exact JSON payload that gets sent to the signing Worker.
fn build_simbrief_dispatch_signing_request(
    payload: &SimBriefDispatchPayload,
    static_id: &str,
    output_page: &str,
) -> Result<SimBriefDispatchSigningRequest, String> {
    let (departure_hour, departure_minute) = extract_departure_parts(&payload.departure_time_utc)?;
    let departure_date =
        normalize_departure_date(&payload.departure_date, &payload.departure_time_utc)?;

    Ok(SimBriefDispatchSigningRequest {
        airline: payload.airline.trim().to_uppercase(),
        flight_number: payload.flight_number.trim().to_uppercase(),
        callsign: payload.callsign.trim().to_uppercase(),
        origin: payload.origin.trim().to_uppercase(),
        destination: payload.destination.trim().to_uppercase(),
        aircraft_type: payload.aircraft_type.trim().to_uppercase(),
        units: payload.units.trim().to_uppercase(),
        departure_hour,
        departure_minute,
        departure_date,
        static_id: static_id.to_string(),
        output_page: output_page.to_string(),
        pilot_id: payload.pilot_id.trim().to_string(),
    })
}

fn validate_simbrief_dispatch_url(raw_dispatch_url: &str) -> Result<Url, String> {
    let url = Url::parse(raw_dispatch_url).map_err(|_| {
        "dispatch_failed: SimBrief signing service returned an invalid dispatch URL.".to_string()
    })?;

    let is_allowed_host = url
        .host_str()
        .map(|host| {
            host.eq_ignore_ascii_case("simbrief.com")
                || host.eq_ignore_ascii_case("www.simbrief.com")
        })
        .unwrap_or(false);

    if url.scheme() != "https" || !is_allowed_host || url.path() != "/ofp/ofp.loader.api.php" {
        return Err(
            "dispatch_failed: SimBrief signing service returned an invalid dispatch URL.".into(),
        );
    }

    Ok(url)
}

#[derive(Debug)]
enum SimBriefSigningFailure {
    Unavailable { context: String },
    InvalidDispatchUrl,
}

async fn request_simbrief_dispatch_url(
    request: &SimBriefDispatchSigningRequest,
) -> Result<Url, SimBriefSigningFailure> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("flight-planner-app/0.1.0")
        .build()
        .map_err(|_| SimBriefSigningFailure::Unavailable {
            context: "client_init_failed".into(),
        })?;

    let response = client
        .post(SIMBRIEF_SIGNING_SERVICE_URL)
        .json(request)
        .send()
        .await
        .map_err(|error| SimBriefSigningFailure::Unavailable {
            context: if error.is_timeout() {
                "request_timeout".into()
            } else {
                "request_failed".into()
            },
        })?;

    let status = response.status();
    if !status.is_success() {
        return Err(SimBriefSigningFailure::Unavailable {
            context: format!("http_status={status}"),
        });
    }

    let response_body = response
        .json::<SimBriefDispatchSigningResponse>()
        .await
        .map_err(|_| SimBriefSigningFailure::InvalidDispatchUrl)?;

    validate_simbrief_dispatch_url(&response_body.dispatch_url)
        .map_err(|_| SimBriefSigningFailure::InvalidDispatchUrl)
}

fn sanitize_static_id(value: &str) -> String {
    value
        .chars()
        .map(|character| match character {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '_' => character,
            _ => '_',
        })
        .collect()
}

fn build_static_id(flight_id: &str, timestamp: u64) -> String {
    let sanitized_flight_id = sanitize_static_id(flight_id);
    format!("FP_{}_{}", sanitized_flight_id, timestamp)
}

fn extract_departure_parts(iso_value: &str) -> Result<(String, String), String> {
    let trimmed = iso_value.trim();
    if trimmed.len() < 16 {
        return Err("validation_failed: Departure time must be an ISO timestamp in UTC.".into());
    }

    let hour = trimmed.get(11..13).unwrap_or_default().to_string();
    let minute = trimmed.get(14..16).unwrap_or_default().to_string();

    if hour.len() != 2
        || minute.len() != 2
        || !hour.chars().all(|character| character.is_ascii_digit())
        || !minute.chars().all(|character| character.is_ascii_digit())
    {
        return Err(
            "validation_failed: Departure time must contain a valid UTC hour and minute.".into(),
        );
    }

    Ok((hour, minute))
}

fn normalize_departure_date(raw_date: &str, departure_time_utc: &str) -> Result<String, String> {
    let trimmed = raw_date.trim().to_uppercase();
    if !trimmed.is_empty() {
        if trimmed.len() == 7
            && trimmed
                .chars()
                .take(2)
                .all(|character| character.is_ascii_digit())
            && trimmed
                .chars()
                .skip(2)
                .take(3)
                .all(|character| character.is_ascii_alphabetic())
            && trimmed
                .chars()
                .skip(5)
                .take(2)
                .all(|character| character.is_ascii_digit())
        {
            return Ok(trimmed);
        }

        return Err("validation_failed: Departure date must be formatted as DDMMMYY.".into());
    }

    extract_departure_date(departure_time_utc)
}

fn extract_departure_date(iso_value: &str) -> Result<String, String> {
    let parsed = DateTime::parse_from_rfc3339(iso_value.trim())
        .map_err(|_| {
            "validation_failed: Departure time must be an ISO timestamp in UTC.".to_string()
        })?
        .with_timezone(&Utc);

    Ok(parsed.format("%d%b%y").to_string().to_uppercase())
}

fn build_outputpage(static_id: &str) -> Result<String, String> {
    Url::parse_with_params(SIMBRIEF_CALLBACK_URL_BASE, &[("static_id", static_id)])
        .map(|url| {
            url.to_string()
                .trim_start_matches("http://")
                .trim_start_matches("https://")
                .to_string()
        })
        .map_err(|error| format!("dispatch_failed: Unable to build SimBrief callback URL: {error}"))
}

fn build_fetch_urls(
    username: &str,
    pilot_id: &str,
    static_id: &str,
) -> Result<Vec<String>, String> {
    let mut urls = Vec::new();
    let normalized_username = username.trim();
    let normalized_pilot_id = pilot_id.trim();

    if !normalized_username.is_empty() {
        let url = Url::parse_with_params(
            SIMBRIEF_FETCH_URL,
            &[
                ("username", normalized_username),
                ("static_id", static_id),
                ("json", "v2"),
            ],
        )
        .map_err(|error| {
            format!("fetch_failed: Unable to build SimBrief username fetch URL: {error}")
        })?;
        urls.push(url.to_string());
    }

    if !normalized_pilot_id.is_empty() {
        let url = Url::parse_with_params(
            SIMBRIEF_FETCH_URL,
            &[
                ("userid", normalized_pilot_id),
                ("static_id", static_id),
                ("json", "v2"),
            ],
        )
        .map_err(|error| {
            format!("fetch_failed: Unable to build SimBrief pilot ID fetch URL: {error}")
        })?;
        urls.push(url.to_string());
    }

    if urls.is_empty() {
        return Err(
            "validation_failed: Save a SimBrief Navigraph Alias or Pilot ID before dispatching."
                .into(),
        );
    }

    Ok(urls)
}

fn is_valid_simbrief_ofp_xml_id(value: &str) -> bool {
    let trimmed = value.trim();
    let (timestamp, suffix) = match trimmed.split_once('_') {
        Some(parts) => parts,
        None => return false,
    };

    timestamp.len() == 10
        && suffix.len() == 10
        && timestamp
            .chars()
            .all(|character| character.is_ascii_digit())
        && suffix
            .chars()
            .all(|character| character.is_ascii_alphanumeric())
}

fn is_valid_simbrief_xml_filename_stem(value: &str) -> bool {
    let normalized = value.trim().to_ascii_uppercase();
    if normalized.is_empty() {
        return false;
    }

    if is_valid_simbrief_ofp_xml_id(&normalized) {
        return true;
    }

    let Some((prefix, timestamp)) = normalized.rsplit_once('_') else {
        return false;
    };

    if timestamp.is_empty()
        || !timestamp
            .chars()
            .all(|character| character.is_ascii_digit())
    {
        return false;
    }

    let Some((name, marker)) = prefix.rsplit_once('_') else {
        return false;
    };

    !name.is_empty()
        && marker == "XML"
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric())
}

fn extract_simbrief_xml_filename_stem(xml_file_value: &str) -> Option<String> {
    // SimBrief returns a full XML URL; we keep only the filename stem for DVA linking.
    let parsed_url = Url::parse(xml_file_value.trim()).ok()?;
    if parsed_url.scheme() != "https" {
        return None;
    }

    let domain = parsed_url.domain()?;
    let is_simbrief_domain = domain.eq_ignore_ascii_case("simbrief.com")
        || domain.eq_ignore_ascii_case("www.simbrief.com")
        || domain.ends_with(".simbrief.com");
    if !is_simbrief_domain {
        return None;
    }

    if !parsed_url.path().starts_with("/ofp/flightplans/xml/") {
        return None;
    }

    let file_name = parsed_url
        .path_segments()
        .and_then(|mut segments| segments.next_back())
        .unwrap_or_default();
    let stem = file_name.strip_suffix(".xml")?;
    let normalized_stem = stem.trim().to_ascii_uppercase();

    if is_valid_simbrief_xml_filename_stem(&normalized_stem) {
        Some(normalized_stem)
    } else {
        None
    }
}

fn is_simbrief_domain(url: &tauri::webview::Url) -> bool {
    url.scheme() == "https"
        && url
            .domain()
            .map(|domain| {
                domain.eq_ignore_ascii_case("simbrief.com")
                    || domain.eq_ignore_ascii_case("www.simbrief.com")
                    || domain.ends_with(".simbrief.com")
                    || domain.eq_ignore_ascii_case("navigraph.com")
                    || domain.ends_with(".navigraph.com")
            })
            .unwrap_or(false)
}

fn is_simbrief_callback_url(url: &tauri::webview::Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url
            // host_str, not domain(): Url::domain() is None for IP hosts like 127.0.0.1.
            .host_str()
            .map(|host| host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost"))
            .unwrap_or(false)
        && url.path() == "/simbrief-callback"
}

// Navigraph's login page (identity.api.navigraph.com) offers "Continue with Google / Apple /
// Microsoft". Each is a same-window link to /external?provider=..., which redirects the dispatch
// window itself (not a popup) to the provider's sign-in pages. Observed 2026-12-18:
//   google    -> accounts.google.com/o/oauth2/v2/auth -> accounts.google.com/v3/signin/accountchooser
//                back to identity.api.navigraph.com/signin-google
//   apple     -> appleid.apple.com/auth/authorize (form_post)
//                back to identity.api.navigraph.com/apple-callback
//   microsoft -> login.microsoftonline.com (inferred from msproxy=1&issuer=mso) -> login.live.com
//                -> account.live.com/interrupt/... (seen after a passkey sign-in)
//                back to identity.api.navigraph.com/signin-microsoft
// Every callback lands on navigraph.com, which is_simbrief_domain already allows.
const NAVIGRAPH_IDENTITY_PROVIDER_HOSTS: &[&str] = &[
    "accounts.google.com",
    "appleid.apple.com",
    "login.microsoftonline.com",
    "login.live.com",
    // Microsoft account "interrupt" pages (e.g. /interrupt/credentialaction after a passkey sign-in).
    "account.live.com",
];

fn is_identity_provider_url(url: &tauri::webview::Url) -> bool {
    // Exact host match only: a suffix match would open the window to every Google/Apple/Microsoft site.
    url.scheme() == "https"
        && url
            .domain()
            .map(|domain| {
                NAVIGRAPH_IDENTITY_PROVIDER_HOSTS
                    .iter()
                    .any(|host| domain.eq_ignore_ascii_case(host))
            })
            .unwrap_or(false)
}

fn is_allowed_simbrief_url(url: &tauri::webview::Url) -> bool {
    is_simbrief_domain(url) || is_simbrief_callback_url(url) || is_identity_provider_url(url)
}

fn close_simbrief_dispatch_window_internal(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(SIMBRIEF_DISPATCH_LABEL) {
        let _ = window.close();
    }
}

fn append_simbrief_debug_log(app: &AppHandle, debug_enabled: bool, message: &str) {
    if debug_enabled {
        append_simbrief_log(app, message);
    }
}

fn spawn_simbrief_background_fetch(
    app: AppHandle,
    window: tauri::WebviewWindow,
    payload: SimBriefDispatchPayload,
    static_id: String,
    session_id: u64,
    debug_enabled: bool,
) {
    tauri::async_runtime::spawn(async move {
        append_simbrief_debug_log(&app, debug_enabled, "fetch-started");
        let result = fetch_simbrief_plan_summary(
            &app,
            &payload.flight_id,
            &payload.username,
            &payload.pilot_id,
            &static_id,
        )
        .await;
        let fetch_succeeded = result.is_ok();
        append_simbrief_debug_log(
            &app,
            debug_enabled,
            &format!("fetch-finished ok={fetch_succeeded}"),
        );
        let dispatch_error = result.as_ref().err().cloned();

        if fetch_succeeded {
            app.state::<SimBriefDispatchManager>()
                .mark_close_on_completion(SIMBRIEF_DISPATCH_LABEL, session_id);
        }

        let delivered = app.state::<SimBriefDispatchManager>().finish(
            SIMBRIEF_DISPATCH_LABEL,
            session_id,
            result,
        );

        if !fetch_succeeded || !delivered {
            if let Some(error) = dispatch_error {
                append_simbrief_log(
                    &app,
                    &format!(
                        "dispatch-failed flightId={} error={error}",
                        payload.flight_id
                    ),
                );
            }
            return;
        }

        tokio::time::sleep(Duration::from_millis(SIMBRIEF_CALLBACK_PAGE_CLOSE_DELAY_MS)).await;
        // Retain the original dispatcher; the label may already belong to a newer dispatch.
        let _ = window.close();
    });
}

fn append_simbrief_log(app: &AppHandle, message: &str) {
    crate::app::logging::append_app_log(app, "SimBrief", message);
}

fn simbrief_callback_success_html() -> &'static str {
    "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>SimBrief Dispatch</title><style>html,body{margin:0;height:100%;background:#10151c;color:#f5f7fa;font-family:Segoe UI,Arial,sans-serif;}body{display:flex;align-items:center;justify-content:center;}.card{text-align:center;padding:24px 28px;max-width:360px;}h1{margin:0 0 10px;font-size:22px;}p{margin:0;font-size:14px;line-height:1.5;color:#c7d2de;}</style></head><body><div class=\"card\"><h1>Dispatch Complete</h1><p>This window will close automatically.</p></div></body></html>"
}

fn spawn_simbrief_callback_page_server() {
    tauri::async_runtime::spawn(async move {
        let listener = match TcpListener::bind("127.0.0.1:43123").await {
            Ok(listener) => listener,
            Err(_) => return,
        };

        let accept_future = async {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut request_buffer = [0_u8; 2048];
                let _ = stream.read(&mut request_buffer).await;
                let body = simbrief_callback_success_html();
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        };

        let _ = tokio::time::timeout(Duration::from_secs(60), accept_future).await;
    });
}

fn build_webview_data_directory(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| {
            format!("dispatch_failed: Unable to resolve SimBrief webview data path: {error}")
        })?
        .join("simbrief-webview");
    fs::create_dir_all(&data_dir).map_err(|error| {
        format!("dispatch_failed: Unable to create SimBrief webview data path: {error}")
    })?;
    Ok(data_dir)
}

fn value_as_string(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(boolean) => Some(boolean.to_string()),
        _ => None,
    }
}

fn find_path_string(value: &Value, path: &[&str]) -> Option<String> {
    let mut current = value;
    for segment in path {
        current = current.get(*segment)?;
    }

    value_as_string(current)
}

fn find_path_value<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = value;
    for segment in path {
        current = current.get(*segment)?;
    }

    Some(current)
}

fn find_key_recursively(value: &Value, target_key: &str) -> Option<String> {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                if key.eq_ignore_ascii_case(target_key) {
                    if let Some(text) = value_as_string(child) {
                        return Some(text);
                    }
                }

                if let Some(found) = find_key_recursively(child, target_key) {
                    return Some(found);
                }
            }

            None
        }
        Value::Array(items) => items
            .iter()
            .find_map(|child| find_key_recursively(child, target_key)),
        _ => None,
    }
}

fn find_first_string(value: &Value, paths: &[&[&str]], keys: &[&str]) -> String {
    for path in paths {
        if let Some(found) = find_path_string(value, path) {
            return found;
        }
    }

    for key in keys {
        if let Some(found) = find_key_recursively(value, key) {
            return found;
        }
    }

    String::new()
}

fn value_as_integer(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number.as_i64().or_else(|| {
            number
                .as_u64()
                .and_then(|number| (number <= i64::MAX as u64).then_some(number as i64))
        }),
        Value::String(text) => text.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn find_path_integer(value: &Value, path: &[&str]) -> Option<i64> {
    let mut current = value;
    for segment in path {
        current = current.get(*segment)?;
    }

    value_as_integer(current)
}

fn extract_passenger_count(value: &Value) -> Option<i64> {
    let prioritized_paths: &[&[&str]] = &[
        &["weights", "pax_count_actual"],
        &["weights", "pax_count"],
        &["general", "passengers"],
        &["pax"],
    ];

    for path in prioritized_paths {
        if let Some(found) = find_path_integer(value, path) {
            return Some(found);
        }
    }

    None
}

fn collect_urls(value: &Value, urls: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for child in map.values() {
                collect_urls(child, urls);
            }
        }
        Value::Array(items) => {
            for child in items {
                collect_urls(child, urls);
            }
        }
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
                urls.push(trimmed.to_string());
            }
        }
        _ => {}
    }
}

fn parse_coordinate_text(text: &str) -> Option<f64> {
    let trimmed = text.trim().replace(',', ".");
    if trimmed.is_empty() {
        return None;
    }

    let mut sign = 1.0;
    let mut body = trimmed.as_str();

    if let Some(first) = body.chars().next() {
        match first {
            '-' => {
                sign = -1.0;
                body = &body[1..];
            }
            '+' => {
                body = &body[1..];
            }
            'S' | 'W' => {
                sign = -1.0;
                body = &body[1..];
            }
            'N' | 'E' => {
                body = &body[1..];
            }
            _ => {}
        }
    }

    if let Some(last) = body.chars().last() {
        match last {
            'S' | 'W' => {
                sign = -1.0;
                body = &body[..body.len().saturating_sub(1)];
            }
            'N' | 'E' => {
                body = &body[..body.len().saturating_sub(1)];
            }
            _ => {}
        }
    }

    let parsed = body.trim().parse::<f64>().ok()?;
    let magnitude = parsed.abs();
    let decimal_degrees = if magnitude > 180.0 {
        let degrees = (magnitude / 100.0).floor();
        let minutes = magnitude - (degrees * 100.0);
        degrees + (minutes / 60.0)
    } else {
        magnitude
    };

    Some(decimal_degrees * sign)
}

fn is_route_context_key(key: &str) -> bool {
    let normalized = key.trim().to_ascii_lowercase();
    matches!(
        normalized.as_str(),
        "navlog"
            | "nav_logs"
            | "route"
            | "route_ifps"
            | "route_navigraph"
            | "waypoint"
            | "waypoints"
            | "fix"
            | "fixes"
            | "leg"
            | "legs"
            | "segment"
            | "segments"
            | "track"
            | "tracks"
            | "point"
            | "points"
            | "fpl"
            | "flightplan"
            | "flight_plan"
            | "plan"
    ) || normalized.contains("navlog")
        || normalized.contains("waypoint")
        || normalized.contains("route")
        || normalized.contains("fix")
        || normalized.contains("track")
}

fn parse_coordinate_value(value: Option<&Value>) -> Option<f64> {
    let value = value?;
    if let Some(number) = value.as_f64() {
        return Some(number);
    }

    value.as_str().and_then(parse_coordinate_text)
}

fn extract_coordinate_pair_from_value(value: &Value) -> Option<(f64, f64)> {
    match value {
        Value::Array(items) => {
            if items.len() < 2 {
                return None;
            }

            let longitude = parse_coordinate_value(items.first());
            let latitude = parse_coordinate_value(items.get(1));

            match (latitude, longitude) {
                (Some(latitude), Some(longitude)) => Some((latitude, longitude)),
                _ => None,
            }
        }
        Value::Object(map) => {
            let latitude = parse_coordinate_value(
                map.get("lat")
                    .or_else(|| map.get("latitude"))
                    .or_else(|| map.get("pos_lat"))
                    .or_else(|| map.get("posLatitude"))
                    .or_else(|| map.get("latitude_deg"))
                    .or_else(|| map.get("y")),
            );
            let longitude = parse_coordinate_value(
                map.get("lon")
                    .or_else(|| map.get("lng"))
                    .or_else(|| map.get("pos_long"))
                    .or_else(|| map.get("pos_lng"))
                    .or_else(|| map.get("posLongitude"))
                    .or_else(|| map.get("longitude_deg"))
                    .or_else(|| map.get("long"))
                    .or_else(|| map.get("longitude"))
                    .or_else(|| map.get("x")),
            );

            if let (Some(latitude), Some(longitude)) = (latitude, longitude) {
                return Some((latitude, longitude));
            }

            for nested_key in [
                "coordinates",
                "coordinate",
                "coords",
                "position",
                "location",
                "point",
                "geo",
                "latlon",
                "lat_lng",
                "latlng",
                "lnglat",
            ] {
                if let Some(nested_value) = map.get(nested_key) {
                    if let Some(pair) = extract_coordinate_pair_from_value(nested_value) {
                        return Some(pair);
                    }
                }
            }

            None
        }
        _ => None,
    }
}

fn extract_route_point_from_map(
    map: &serde_json::Map<String, Value>,
    route_context: bool,
) -> Option<SimBriefRoutePoint> {
    let ident = find_first_string(
        &Value::Object(map.clone()),
        &[
            &["ident"],
            &["name"],
            &["waypoint"],
            &["fix"],
            &["point"],
            &["code"],
        ],
        &["ident", "name", "waypoint", "fix", "point", "code"],
    );

    if !route_context {
        return None;
    }

    let (latitude, longitude) = extract_coordinate_pair_from_value(&Value::Object(map.clone()))?;

    Some(SimBriefRoutePoint {
        ident,
        latitude,
        longitude,
    })
}

fn extract_route_point_from_array(
    items: &[Value],
    route_context: bool,
) -> Option<SimBriefRoutePoint> {
    if !route_context || items.len() < 2 {
        return None;
    }

    let longitude = parse_coordinate_value(items.first())?;
    let latitude = parse_coordinate_value(items.get(1))?;

    Some(SimBriefRoutePoint {
        ident: String::new(),
        latitude,
        longitude,
    })
}

fn push_route_point(
    point: SimBriefRoutePoint,
    points: &mut Vec<SimBriefRoutePoint>,
    seen: &mut HashSet<String>,
) {
    let key = format!("{:.6}:{:.6}", point.latitude, point.longitude);
    if seen.insert(key) {
        points.push(point);
    }
}

fn collect_route_points(
    value: &Value,
    route_context: bool,
    points: &mut Vec<SimBriefRoutePoint>,
    seen: &mut HashSet<String>,
) {
    match value {
        Value::Object(map) => {
            let next_route_context =
                route_context || map.keys().any(|key| is_route_context_key(key));

            if let Some(point) = extract_route_point_from_map(map, next_route_context) {
                push_route_point(point, points, seen);
            }

            for child in map.values() {
                collect_route_points(child, next_route_context, points, seen);
            }
        }
        Value::Array(items) => {
            if let Some(point) = extract_route_point_from_array(items, route_context) {
                push_route_point(point, points, seen);
            }

            for child in items {
                collect_route_points(child, route_context, points, seen);
            }
        }
        _ => {}
    }
}

fn extract_simbrief_route_points(json: &Value) -> Vec<SimBriefRoutePoint> {
    let mut points = Vec::new();
    let mut seen = HashSet::new();
    let route_paths: &[&[&str]] = &[
        &["navlog"],
        &["nav_log"],
        &["route"],
        &["route_ifps"],
        &["route_navigraph"],
        &["atc", "route"],
        &["atc", "route_ifps"],
        &["atc", "route_navigraph"],
        &["flightplan"],
        &["flight_plan"],
    ];

    let mut found_route_container = false;
    for path in route_paths {
        if let Some(container) = find_path_value(json, path) {
            found_route_container = true;
            collect_route_points(container, true, &mut points, &mut seen);
        }
    }

    if !found_route_container || points.is_empty() {
        collect_route_points(json, false, &mut points, &mut seen);
    }

    points
}

fn normalize_simbrief_plan(json: &Value, static_id: &str) -> SimBriefPlanSummary {
    let mut urls = Vec::new();
    collect_urls(json, &mut urls);
    let route_points = extract_simbrief_route_points(json);
    let generated_at_utc = find_first_string(
        json,
        &[
            &["params", "time_generated"],
            &["general", "time_generated"],
            &["times", "generated"],
        ],
        &["time_generated", "generated", "created"],
    );

    let pdf_url = urls
        .iter()
        .find(|url| url.to_ascii_lowercase().contains(".pdf"))
        .cloned()
        .unwrap_or_default();
    let ofp_url = urls
        .iter()
        .find(|url| *url != &pdf_url && url.contains("simbrief.com"))
        .cloned()
        .unwrap_or_default();

    SimBriefPlanSummary {
        status: "ready".into(),
        generated_at_utc: if generated_at_utc.is_empty() {
            iso_now_utc()
        } else {
            generated_at_utc
        },
        static_id: static_id.to_string(),
        ofp_xml_id: String::new(),
        aircraft_type: extract_simbrief_aircraft_type(json),
        callsign: find_first_string(json, &[&["params", "callsign"]], &["callsign"]),
        route: find_first_string(
            json,
            &[
                &["general", "route"],
                &["atc", "route"],
                &["params", "route"],
            ],
            &["route"],
        ),
        cruise_altitude: find_first_string(
            json,
            &[
                &["general", "initial_altitude"],
                &["params", "initial_altitude"],
                &["params", "fl"],
            ],
            &["initial_altitude", "fl"],
        ),
        alternate: find_first_string(
            json,
            &[&["general", "alternate"], &["params", "altn"]],
            &["alternate", "altn"],
        ),
        ete: find_first_string(
            json,
            &[
                &["times", "est_time_enroute"],
                &["general", "ete"],
                &["times", "enroute_time"],
            ],
            &["est_time_enroute", "ete", "enroute_time"],
        ),
        block_fuel: find_first_string(
            json,
            &[
                &["fuel", "plan_ramp"],
                &["fuel", "block"],
                &["fuel", "block_fuel"],
            ],
            &["plan_ramp", "block", "block_fuel"],
        ),
        pax: extract_passenger_count(json),
        ofp_url,
        pdf_url,
        route_points,
    }
}

fn truncate_for_error(text: &str) -> String {
    let mut truncated = text.trim().replace('\n', " ");
    if truncated.len() > 180 {
        truncated.truncate(180);
        truncated.push_str("...");
    }
    truncated
}

fn normalize_aircraft_code(value: &str) -> Option<String> {
    let normalized = value.trim().to_uppercase();
    if normalized.len() < 3
        || normalized.len() > 5
        || !normalized
            .chars()
            .all(|character| character.is_ascii_alphanumeric())
        || !normalized
            .chars()
            .any(|character| character.is_ascii_alphabetic())
    {
        None
    } else {
        Some(normalized)
    }
}

fn normalize_simbrief_aircraft_name(value: &str) -> Option<String> {
    let normalized = value.trim().to_uppercase();
    if normalized.len() < 3
        || normalized.len() > 16
        || normalized.contains('/')
        || normalized
            .chars()
            .any(|character| character.is_whitespace())
        || !normalized
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
        || !normalized
            .chars()
            .any(|character| character.is_ascii_alphabetic())
    {
        None
    } else {
        Some(normalized)
    }
}

fn extract_simbrief_aircraft_type(json: &Value) -> String {
    if let Some(name) = find_path_string(json, &["aircraft", "name"]).and_then(|value| {
        normalize_simbrief_aircraft_name(&value).or_else(|| normalize_aircraft_code(&value))
    }) {
        return name;
    }

    let prioritized_paths: &[&[&str]] = &[
        &["aircraft", "icao"],
        &["aircraft", "type"],
        &["aircraft", "code"],
        &["aircraft", "basetype"],
        &["general", "icao_aircraft"],
        &["params", "type"],
    ];

    for path in prioritized_paths {
        if let Some(code) =
            find_path_string(json, path).and_then(|value| normalize_aircraft_code(&value))
        {
            return code;
        }
    }

    String::new()
}

#[cfg(test)]
fn normalize_planformat(value: &str) -> Option<String> {
    let normalized = value.trim().to_uppercase();
    if normalized.len() < 2
        || normalized.len() > 32
        || !normalized
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
    {
        None
    } else {
        Some(normalized)
    }
}

#[cfg(test)]
fn normalize_aircraft_name(value: &str) -> String {
    String::from(value.trim())
}

#[cfg(test)]
fn collect_values_for_keys<'a>(
    value: &'a Value,
    target_keys: &[&str],
    matches: &mut Vec<&'a Value>,
) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                if target_keys
                    .iter()
                    .any(|target| key.eq_ignore_ascii_case(target))
                {
                    matches.push(child);
                }
                collect_values_for_keys(child, target_keys, matches);
            }
        }
        Value::Array(items) => {
            for child in items {
                collect_values_for_keys(child, target_keys, matches);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
fn collect_aircraft_codes(value: &Value, codes: &mut std::collections::BTreeSet<String>) {
    match value {
        Value::String(text) => {
            if let Some(code) = normalize_aircraft_code(text) {
                codes.insert(code);
            }
        }
        Value::Array(items) => {
            for child in items {
                if child.is_array() || child.is_object() {
                    collect_aircraft_codes(child, codes);
                }
            }
        }
        Value::Object(map) => {
            for (key, child) in map {
                if !matches!(
                    key.as_str(),
                    "id" | "icao"
                        | "type"
                        | "code"
                        | "value"
                        | "name"
                        | "label"
                        | "accuracy"
                        | "chart_data"
                        | "costindex_data"
                        | "tlr_data"
                        | "last_updated"
                        | "popularity_pct"
                        | "name_short"
                        | "name_long"
                ) {
                    if let Some(code) = normalize_aircraft_code(key) {
                        codes.insert(code);
                    }
                }

                if matches!(
                    key.as_str(),
                    "icao" | "type" | "code" | "value" | "id" | "basetype"
                ) {
                    if let Some(code) = child.as_str().and_then(normalize_aircraft_code) {
                        codes.insert(code);
                    }
                }

                for field in ["icao", "type", "code", "value", "id", "basetype"] {
                    if let Some(code) = child
                        .get(field)
                        .and_then(Value::as_str)
                        .and_then(normalize_aircraft_code)
                    {
                        codes.insert(code);
                    }
                }

                if child.is_array() || child.is_object() {
                    collect_aircraft_codes(child, codes);
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
fn parse_aircraft_type_options(value: &Value) -> Vec<SimBriefAircraftTypeOption> {
    let mut types = std::collections::BTreeMap::new();

    if let Some(aircraft) = value.get("aircraft").and_then(Value::as_object) {
        for (key, child) in aircraft {
            let Some(code) = normalize_aircraft_code(key) else {
                continue;
            };

            let name = child
                .get("name")
                .and_then(Value::as_str)
                .map(normalize_aircraft_name)
                .filter(|text| !text.is_empty())
                .unwrap_or_else(|| code.clone());

            types.insert(code.clone(), SimBriefAircraftTypeOption { code, name });
        }
    }

    if types.is_empty() {
        let mut codes = std::collections::BTreeSet::new();
        let mut type_values = Vec::new();
        collect_values_for_keys(
            value,
            &["type", "types", "aircraft", "aircraft_types"],
            &mut type_values,
        );

        for matched in type_values {
            collect_aircraft_codes(matched, &mut codes);
        }

        for code in codes {
            types.insert(
                code.clone(),
                SimBriefAircraftTypeOption {
                    code: code.clone(),
                    name: code,
                },
            );
        }
    }

    types.into_values().collect()
}

#[cfg(test)]
fn collect_planformats(value: &Value, formats: &mut std::collections::BTreeSet<String>) {
    match value {
        Value::String(text) => {
            if let Some(format) = normalize_planformat(text) {
                formats.insert(format);
            }
        }
        Value::Array(items) => {
            for child in items {
                if child.is_array() || child.is_object() {
                    collect_planformats(child, formats);
                }
            }
        }
        Value::Object(map) => {
            for (key, child) in map {
                if !matches!(
                    key.as_str(),
                    "id" | "value" | "code" | "name" | "layout" | "name_short" | "name_long"
                ) {
                    if let Some(format) = normalize_planformat(key) {
                        formats.insert(format);
                    }
                }

                if matches!(
                    key.as_str(),
                    "id" | "value" | "code" | "layout" | "name_short"
                ) {
                    if let Some(format) = child.as_str().and_then(normalize_planformat) {
                        formats.insert(format);
                    }
                }

                for field in ["id", "value", "code", "layout", "name_short"] {
                    if let Some(format) = child
                        .get(field)
                        .and_then(Value::as_str)
                        .and_then(normalize_planformat)
                    {
                        formats.insert(format);
                    }
                }

                if child.is_array() || child.is_object() {
                    collect_planformats(child, formats);
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
fn parse_simbrief_inputs_list(value: &Value) -> SimBriefInputsList {
    let mut planformat_values = Vec::new();
    collect_values_for_keys(
        value,
        &["planformat", "planformats", "layout", "layouts"],
        &mut planformat_values,
    );

    let mut planformats = std::collections::BTreeSet::new();
    for matched in planformat_values {
        collect_planformats(matched, &mut planformats);
    }

    SimBriefInputsList {
        types: parse_aircraft_type_options(value),
        planformats: planformats.into_iter().collect(),
    }
}

async fn fetch_text_from_url(client: &reqwest::Client, url: &str) -> Result<String, String> {
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|error| format!("fetch_failed: SimBrief fetch request failed: {error}"))?;

    let status = response.status();
    let body = response.text().await.map_err(|error| {
        format!("fetch_failed: Unable to read SimBrief fetch response: {error}")
    })?;

    if !status.is_success() {
        return Err(format!(
            "fetch_failed: SimBrief returned HTTP {} while fetching OFP data: {}",
            status,
            truncate_for_error(&body)
        ));
    }

    Ok(body)
}

fn extract_xml_file_value(body: &str) -> Option<String> {
    let open_tag = "<xml_file>";
    let close_tag = "</xml_file>";
    let start = body.find(open_tag)? + open_tag.len();
    let end = body[start..].find(close_tag)? + start;
    Some(body[start..end].trim().to_string())
}

async fn fetch_simbrief_xml_file_stem(
    client: &reqwest::Client,
    username: &str,
    static_id: &str,
) -> Option<String> {
    // Fetches the SimBrief XML response and extracts only the XML filename stem.
    let normalized_username = username.trim();
    if normalized_username.is_empty() {
        return None;
    }

    let url = Url::parse_with_params(
        SIMBRIEF_FETCH_URL,
        &[("username", normalized_username), ("static_id", static_id)],
    )
    .ok()?;

    let body = fetch_text_from_url(client, url.as_ref()).await.ok()?;
    let xml_file = extract_xml_file_value(&body)?;
    extract_simbrief_xml_filename_stem(&xml_file)
}

async fn fetch_simbrief_plan_summary(
    _app: &AppHandle,
    _flight_id: &str,
    username: &str,
    pilot_id: &str,
    static_id: &str,
) -> Result<SimBriefPlanSummary, String> {
    let fetch_urls = build_fetch_urls(username, pilot_id, static_id)?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("flight-planner-app/0.1.0")
        .build()
        .map_err(|error| {
            format!("fetch_failed: Unable to initialize SimBrief HTTP client: {error}")
        })?;

    let mut last_error = String::from("fetch_failed: Unable to retrieve SimBrief OFP data.");

    for attempt in 0..SIMBRIEF_FETCH_RETRY_COUNT {
        for url in &fetch_urls {
            match fetch_text_from_url(&client, url).await {
                Ok(body) => {
                    let json = serde_json::from_str::<Value>(&body).map_err(|error| {
                        format!(
                            "fetch_failed: SimBrief returned a non-JSON OFP payload: {} ({error})",
                            truncate_for_error(&body)
                        )
                    })?;

                    let mut plan = normalize_simbrief_plan(&json, static_id);
                    let ofp_xml_id =
                        fetch_simbrief_xml_file_stem(&client, username, static_id).await;

                    if let Some(ofp_xml_id) = ofp_xml_id {
                        plan.ofp_xml_id = ofp_xml_id;
                    }

                    return Ok(plan);
                }
                Err(error) => {
                    last_error = error;
                }
            }
        }

        if attempt + 1 < SIMBRIEF_FETCH_RETRY_COUNT {
            tokio::time::sleep(Duration::from_secs(SIMBRIEF_FETCH_RETRY_DELAY_SECONDS)).await;
        }
    }

    Err(last_error)
}

pub fn close_simbrief_dispatch_window(app: AppHandle) {
    close_simbrief_dispatch_window_internal(&app);
}

pub async fn refresh_simbrief_dispatch(
    app: AppHandle,
    payload: SimBriefRefreshPayload,
    debug_enabled: bool,
) -> Result<SimBriefPlanSummary, String> {
    let flight_id = payload.flight_id.trim().to_string();
    let static_id = payload.static_id.trim().to_string();
    let username = payload.username.trim().to_string();
    let pilot_id = payload.pilot_id.trim().to_string();

    append_simbrief_debug_log(
        &app,
        debug_enabled,
        &format!(
            "refresh-requested flightId={} staticId={}",
            flight_id, static_id
        ),
    );

    if static_id.is_empty() {
        return Err("validation_failed: A SimBrief plan id is required before refreshing.".into());
    }

    if username.is_empty() && pilot_id.is_empty() {
        return Err(
            "validation_failed: Save a SimBrief Navigraph Alias or Pilot ID before refreshing."
                .into(),
        );
    }

    let plan =
        fetch_simbrief_plan_summary(&app, &flight_id, &username, &pilot_id, &static_id).await?;

    append_simbrief_debug_log(
        &app,
        debug_enabled,
        &format!(
            "refresh-succeeded flightId={} staticId={} aircraftType={}",
            flight_id, static_id, plan.aircraft_type
        ),
    );

    Ok(plan)
}

pub async fn start_simbrief_dispatch(
    app: AppHandle,
    manager: State<'_, SimBriefDispatchManager>,
    payload: SimBriefDispatchPayload,
    debug_enabled: bool,
) -> Result<SimBriefPlanSummary, String> {
    let normalized_payload = SimBriefDispatchPayload {
        flight_id: payload.flight_id.trim().to_string(),
        airline: payload.airline.trim().to_uppercase(),
        flight_number: payload.flight_number.trim().to_string(),
        callsign: payload.callsign.trim().to_uppercase(),
        origin: payload.origin.trim().to_uppercase(),
        destination: payload.destination.trim().to_uppercase(),
        aircraft_type: payload.aircraft_type.trim().to_uppercase(),
        units: if payload.units.trim().eq_ignore_ascii_case("KGS") {
            "KGS".into()
        } else {
            "LBS".into()
        },
        departure_time_utc: payload.departure_time_utc.trim().to_string(),
        departure_date: payload.departure_date.trim().to_uppercase(),
        username: payload.username.trim().to_string(),
        pilot_id: payload.pilot_id.trim().to_string(),
    };

    append_simbrief_debug_log(
        &app,
        debug_enabled,
        &format!(
            "dispatch-requested flightId={} origin={} destination={} aircraftType={}",
            normalized_payload.flight_id,
            normalized_payload.origin,
            normalized_payload.destination,
            normalized_payload.aircraft_type
        ),
    );

    if normalized_payload.airline.is_empty()
        || normalized_payload.flight_number.is_empty()
        || normalized_payload.callsign.is_empty()
        || normalized_payload.origin.is_empty()
        || normalized_payload.destination.is_empty()
        || normalized_payload.aircraft_type.is_empty()
        || normalized_payload.departure_time_utc.is_empty()
    {
        return Err("validation_failed: SimBrief dispatch requires flight number, callsign, origin, destination, aircraft type, and departure time.".into());
    }

    let timestamp = unix_timestamp();
    let static_id = build_static_id(&normalized_payload.flight_id, timestamp);
    let outputpage = build_outputpage(&static_id)?;
    let signing_request =
        build_simbrief_dispatch_signing_request(&normalized_payload, &static_id, &outputpage)?;

    append_simbrief_debug_log(
        &app,
        debug_enabled,
        &format!(
            "dispatch-signing-requested flightId={} staticId={}",
            normalized_payload.flight_id, static_id
        ),
    );

    let dispatch_url = match request_simbrief_dispatch_url(&signing_request).await {
        Ok(url) => {
            append_simbrief_debug_log(
                &app,
                debug_enabled,
                &format!(
                    "dispatch-signing-finished ok=true flightId={} staticId={}",
                    normalized_payload.flight_id, static_id
                ),
            );
            url
        }
        Err(SimBriefSigningFailure::Unavailable { context }) => {
            append_simbrief_log(
                &app,
                &format!(
                    "dispatch-signing-finished ok=false flightId={} staticId={} reason={}",
                    normalized_payload.flight_id, static_id, context
                ),
            );
            return Err("dispatch_failed: SimBrief signing service unavailable.".into());
        }
        Err(SimBriefSigningFailure::InvalidDispatchUrl) => {
            append_simbrief_log(
                &app,
                &format!(
                    "dispatch-signing-finished ok=false flightId={} staticId={} reason=invalid_dispatch_url",
                    normalized_payload.flight_id, static_id
                ),
            );
            return Err(
                "dispatch_failed: SimBrief signing service returned an invalid dispatch URL."
                    .into(),
            );
        }
    };

    close_simbrief_dispatch_window_internal(&app);
    spawn_simbrief_callback_page_server();
    let webview_data_directory = build_webview_data_directory(&app)?;

    let (sender, receiver) = oneshot::channel();
    let session_id = NEXT_DISPATCH_SESSION.fetch_add(1, Ordering::Relaxed);
    manager.begin(SIMBRIEF_DISPATCH_LABEL.to_string(), session_id, sender)?;

    let app_for_close = app.clone();
    let app_for_timeout = app.clone();
    let app_for_navigation_log = app.clone();

    let window = WebviewWindowBuilder::new(
        &app,
        SIMBRIEF_DISPATCH_LABEL,
        WebviewUrl::External(dispatch_url),
    )
    .title("SimBrief Dispatch")
    .inner_size(600.0, 260.0)
    .min_inner_size(600.0, 260.0)
    .resizable(true)
    .center()
    .data_directory(webview_data_directory)
    .on_page_load(move |_webview_window, _payload| {})
    .on_navigation(move |url| {
        if is_simbrief_callback_url(url) {
            return true;
        }

        let allowed = is_allowed_simbrief_url(url);
        if !allowed {
            // Blocked navigations are otherwise silent (the page just stops), so record the
            // destination. Query strings are omitted because sign-in URLs carry state and codes.
            append_simbrief_log(
                &app_for_navigation_log,
                &format!(
                    "navigation-blocked url={}://{}{}",
                    url.scheme(),
                    url.host_str().unwrap_or(""),
                    url.path()
                ),
            );
        }
        allowed
    })
    .build()
    .map_err(|error| {
        // Once the manager is active, any startup failure must clear it before returning.
        let message = format!("dispatch_failed: Unable to open SimBrief dispatch window: {error}");
        app.state::<SimBriefDispatchManager>().finish(
            SIMBRIEF_DISPATCH_LABEL,
            session_id,
            Err(message.clone()),
        );
        message
    })?;

    spawn_simbrief_background_fetch(
        app.clone(),
        window.clone(),
        normalized_payload.clone(),
        static_id.clone(),
        session_id,
        debug_enabled,
    );

    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed)
            && app_for_close
                .state::<SimBriefDispatchManager>()
                .should_treat_close_as_cancel(SIMBRIEF_DISPATCH_LABEL, session_id)
        {
            app_for_close.state::<SimBriefDispatchManager>().finish(
                SIMBRIEF_DISPATCH_LABEL,
                session_id,
                Err("cancelled: SimBrief dispatch window was closed before the flight plan returned.".into()),
            );
        }
    });

    match tokio::time::timeout(
        Duration::from_secs(SIMBRIEF_DISPATCH_TIMEOUT_SECONDS),
        receiver,
    )
    .await
    {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("dispatch_failed: SimBrief dispatch stopped unexpectedly.".into()),
        Err(_) => {
            app_for_timeout.state::<SimBriefDispatchManager>().finish(
                SIMBRIEF_DISPATCH_LABEL,
                session_id,
                Err(
                    "auth_failed: Timed out waiting for SimBrief login or flight plan generation."
                        .into(),
                ),
            );
            let _ = window.close();
            Err(
                "auth_failed: Timed out waiting for SimBrief login or flight plan generation."
                    .into(),
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_payload() -> SimBriefDispatchPayload {
        SimBriefDispatchPayload {
            flight_id: "DAL|1234|KATL|KLAX|2026-04-01T12:30:00.000Z|0".into(),
            airline: "DAL".into(),
            flight_number: "1234".into(),
            callsign: "DAL1234".into(),
            origin: "KATL".into(),
            destination: "KLAX".into(),
            aircraft_type: "A321".into(),
            units: "LBS".into(),
            departure_time_utc: "2026-04-01T12:30:00.000Z".into(),
            departure_date: "".into(),
            username: "captainjake".into(),
            pilot_id: "1234567".into(),
        }
    }

    #[test]
    fn build_simbrief_dispatch_signing_request_sanitizes_payload_and_departure_time() {
        let payload = sample_payload();
        let outputpage = build_outputpage("FP_TEST_1").expect("outputpage");
        let request = build_simbrief_dispatch_signing_request(&payload, "FP_TEST_1", &outputpage)
            .expect("signing request");
        let value = serde_json::to_value(request).expect("request json");

        assert_eq!(value["airline"], "DAL");
        assert_eq!(value["flightNumber"], "1234");
        assert_eq!(value["callsign"], "DAL1234");
        assert_eq!(value["origin"], "KATL");
        assert_eq!(value["destination"], "KLAX");
        assert_eq!(value["aircraftType"], "A321");
        assert_eq!(value["units"], "LBS");
        assert_eq!(value["departureHour"], "12");
        assert_eq!(value["departureMinute"], "30");
        assert_eq!(value["staticId"], "FP_TEST_1");
        assert_eq!(value["outputPage"], outputpage);
        assert_eq!(value["pilotId"], "1234567");
    }

    fn allowed(raw: &str) -> bool {
        is_allowed_simbrief_url(&tauri::webview::Url::parse(raw).expect("test url"))
    }

    #[test]
    fn dispatch_window_allows_simbrief_navigraph_and_callback() {
        assert!(allowed("https://www.simbrief.com/ofp/ofp.loader.api.php"));
        assert!(allowed("https://identity.api.navigraph.com/login"));
        assert!(allowed(
            "https://identity.api.navigraph.com/signin-google?code=x"
        ));
        assert!(allowed("http://127.0.0.1:43123/simbrief-callback"));
    }

    #[test]
    fn dispatch_window_allows_navigraph_identity_providers() {
        // Google: the OAuth entry point and the account chooser it redirects to.
        assert!(allowed(
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=x"
        ));
        assert!(allowed(
            "https://accounts.google.com/v3/signin/accountchooser?client_id=x"
        ));
        // Apple
        assert!(allowed(
            "https://appleid.apple.com/auth/authorize?client_id=x"
        ));
        // Microsoft (consumer accounts)
        assert!(allowed(
            "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize"
        ));
        assert!(allowed(
            "https://login.live.com/oauth20_authorize.srf?client_id=x"
        ));
        // Observed after a Windows Hello passkey sign-in.
        assert!(allowed(
            "https://account.live.com/interrupt/credentialaction"
        ));
    }

    #[test]
    fn dispatch_window_blocks_lookalike_and_insecure_provider_urls() {
        assert!(!allowed("http://accounts.google.com/o/oauth2/v2/auth"));
        assert!(!allowed("http://appleid.apple.com/auth/authorize"));
        assert!(!allowed(
            "https://accounts.google.com.evil.example/o/oauth2/v2/auth"
        ));
        assert!(!allowed("https://evilaccounts.google.com/"));
        assert!(!allowed(
            "https://appleid.apple.com.evil.example/auth/authorize"
        ));
        assert!(!allowed("https://login.live.com.evil.example/"));
        assert!(!allowed("https://www.google.com/search?q=simbrief"));
        assert!(!allowed("https://www.apple.com/"));
        assert!(!allowed("https://www.microsoft.com/"));
        assert!(!allowed("https://evil.example.com/"));
    }

    #[test]
    fn validate_simbrief_dispatch_url_accepts_expected_loader_endpoint() {
        let url = validate_simbrief_dispatch_url(
            "https://www.simbrief.com/ofp/ofp.loader.api.php?foo=bar",
        )
        .expect("valid dispatch url");

        assert_eq!(url.scheme(), "https");
        assert_eq!(url.host_str(), Some("www.simbrief.com"));
        assert_eq!(url.path(), "/ofp/ofp.loader.api.php");
    }

    #[test]
    fn validate_simbrief_dispatch_url_rejects_unexpected_host_or_scheme() {
        let host_error =
            validate_simbrief_dispatch_url("https://evil.example.com/ofp/ofp.loader.api.php")
                .expect_err("unexpected host should fail");
        let scheme_error =
            validate_simbrief_dispatch_url("http://www.simbrief.com/ofp/ofp.loader.api.php")
                .expect_err("http scheme should fail");
        let path_error = validate_simbrief_dispatch_url("https://www.simbrief.com/ofp/other.php")
            .expect_err("unexpected path should fail");

        assert_eq!(
            host_error,
            "dispatch_failed: SimBrief signing service returned an invalid dispatch URL."
        );
        assert_eq!(
            scheme_error,
            "dispatch_failed: SimBrief signing service returned an invalid dispatch URL."
        );
        assert_eq!(
            path_error,
            "dispatch_failed: SimBrief signing service returned an invalid dispatch URL."
        );
    }

    #[test]
    fn build_fetch_urls_prefers_alias_before_pilot_id() {
        let urls = build_fetch_urls("captainjake", "1234567", "FP_TEST_1").expect("fetch urls");

        assert_eq!(urls.len(), 2);
        assert!(urls[0].contains("username=captainjake"));
        assert!(urls[0].contains("static_id=FP_TEST_1"));
        assert!(urls[1].contains("userid=1234567"));
    }

    #[test]
    fn build_fetch_urls_errors_when_no_user_identifier_exists() {
        let error = build_fetch_urls("", "", "FP_TEST_1").expect_err("missing user id should fail");
        assert!(error.contains("Navigraph Alias or Pilot ID"));
    }

    #[test]
    fn normalize_simbrief_plan_reads_passenger_count_from_generated_response() {
        let value = serde_json::json!({
            "weights": {
                "pax_count_actual": "148"
            }
        });

        let plan = normalize_simbrief_plan(&value, "FP_TEST_1");

        assert_eq!(plan.pax, Some(148));
    }

    #[test]
    fn normalize_simbrief_plan_falls_back_to_general_passengers_and_preserves_zero() {
        let value = serde_json::json!({
            "general": {
                "passengers": 0
            }
        });

        let plan = normalize_simbrief_plan(&value, "FP_TEST_2");

        assert_eq!(plan.pax, Some(0));
    }

    #[test]
    fn normalize_simbrief_plan_falls_back_to_direct_pax_field() {
        let value = serde_json::json!({
            "pax": "42"
        });

        let plan = normalize_simbrief_plan(&value, "FP_TEST_3");

        assert_eq!(plan.pax, Some(42));
    }

    #[test]
    fn normalize_simbrief_plan_ignores_generic_type_fields_for_aircraft_code() {
        let value = serde_json::json!({
            "type": "DEP/ARR",
            "params": {
                "type": "DEP/ARR"
            },
            "aircraft": {
                "name": "A321",
                "code": "A320"
            },
            "general": {
                "icao_aircraft": "A320"
            }
        });

        let plan = normalize_simbrief_plan(&value, "FP_TEST_4");

        assert_eq!(plan.aircraft_type, "A321");
    }

    #[test]
    fn normalize_simbrief_plan_prefers_hyphenated_aircraft_name() {
        let value = serde_json::json!({
            "aircraft": {
                "name": "A350-900",
                "icao": "A359"
            }
        });

        let plan = normalize_simbrief_plan(&value, "FP_TEST_5");

        assert_eq!(plan.aircraft_type, "A350-900");
    }

    #[test]
    fn extract_simbrief_xml_filename_stem_reads_xml_file_url() {
        let xml_file = "https://www.simbrief.com/ofp/flightplans/xml/KABEKCVG_XML_1778384844.xml";
        let stem = extract_simbrief_xml_filename_stem(xml_file).expect("xml stem");

        assert_eq!(stem, "KABEKCVG_XML_1778384844");
    }

    #[test]
    fn extract_simbrief_xml_filename_stem_rejects_wrong_path() {
        let xml_file = "https://www.simbrief.com/briefing/latest?static_id=FP_TEST_1";

        assert!(extract_simbrief_xml_filename_stem(xml_file).is_none());
    }

    #[test]
    fn parse_simbrief_inputs_list_extracts_types_and_planformats() {
        let value = serde_json::json!({
            "aircraft": {
                "A20N": {"id": "A20N", "name": "A320-200N"},
                "B738": {"id": "B738", "name": "B737-800"}
            },
            "planformat": {
                "LIDO": "Lido",
                "DAL": "Delta"
            },
            "aircraft_types": [
                {"icao": "A359", "name": "Airbus A350-900"}
            ]
        });

        let parsed = parse_simbrief_inputs_list(&value);

        assert_eq!(
            parsed.types,
            vec![
                SimBriefAircraftTypeOption {
                    code: "A20N".to_string(),
                    name: "A320-200N".to_string()
                },
                SimBriefAircraftTypeOption {
                    code: "B738".to_string(),
                    name: "B737-800".to_string()
                }
            ]
        );
        assert_eq!(
            parsed.planformats,
            vec!["DAL".to_string(), "LIDO".to_string()]
        );
    }

    #[test]
    fn extract_simbrief_route_points_prefers_route_containers_and_preserves_order() {
        let value = serde_json::json!({
            "route": "KATL FIX1 FIX2 KLAX",
            "navlog": {
                "waypoints": [
                    {
                        "ident": "FIX1",
                        "lat": 33.6407,
                        "lon": -84.4277
                    },
                    {
                        "ident": "FIX2",
                        "coordinates": [-95.1234, 36.5678]
                    },
                    [-118.4085, 33.9416],
                    {
                        "ident": "FIX2",
                        "lat": 36.5678,
                        "lon": -95.1234
                    }
                ]
            }
        });

        let points = extract_simbrief_route_points(&value);

        assert_eq!(
            points,
            vec![
                SimBriefRoutePoint {
                    ident: "FIX1".to_string(),
                    latitude: 33.6407,
                    longitude: -84.4277
                },
                SimBriefRoutePoint {
                    ident: "FIX2".to_string(),
                    latitude: 36.5678,
                    longitude: -95.1234
                },
                SimBriefRoutePoint {
                    ident: String::new(),
                    latitude: 33.9416,
                    longitude: -118.4085
                }
            ]
        );
    }

    #[test]
    fn extract_simbrief_route_points_handles_route_ifps_coordinate_arrays() {
        let value = serde_json::json!({
            "atc": {
                "route_ifps": [
                    ["-122.3750", "37.6189"],
                    ["-121.0000", "38.5000"]
                ]
            }
        });

        let points = extract_simbrief_route_points(&value);

        assert_eq!(
            points,
            vec![
                SimBriefRoutePoint {
                    ident: String::new(),
                    latitude: 37.6189,
                    longitude: -122.375
                },
                SimBriefRoutePoint {
                    ident: String::new(),
                    latitude: 38.5,
                    longitude: -121.0
                }
            ]
        );
    }

    #[test]
    fn extract_simbrief_route_points_reads_pos_lat_and_pos_long() {
        let value = serde_json::json!({
            "navlog": [
                {
                    "ident": "SSY",
                    "pos_lat": 40.546417,
                    "pos_long": -3.575194
                },
                {
                    "ident": "MD901",
                    "pos_lat": 40.636417,
                    "pos_long": -3.542639
                }
            ]
        });

        let points = extract_simbrief_route_points(&value);

        assert_eq!(
            points,
            vec![
                SimBriefRoutePoint {
                    ident: "SSY".to_string(),
                    latitude: 40.546417,
                    longitude: -3.575194
                },
                SimBriefRoutePoint {
                    ident: "MD901".to_string(),
                    latitude: 40.636417,
                    longitude: -3.542639
                }
            ]
        );
    }
}
