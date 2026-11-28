//! Ignored production-control-plane acceptance probe. Run via scripts/managed-live.sh.

mod admin;
mod evidence;
mod image_jobs;
mod text_stream;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use chrono::Utc;
use reqwest::{Method, Url};
use serde_json::json;
use uuid::Uuid;

use crate::managed::control_plane::ControlPlaneClient;
use crate::managed::types::{ManagedErrorCode, SessionChangedReason};
use crate::managed::{ManagedError, ManagedState, SessionFileStore, SESSION_FILE_NAME};

use admin::{Admin, Fixture};
use evidence::Observations;
use image_jobs::ImageJobs;

const CONTROL_ORIGIN: &str = "https://luminae.wmj.lol";
const IMAGE_MODEL: &str = "e2e-image";
const UNAVAILABLE_IMAGE_MODEL: &str = "e2e-image-502";
const TEXT_MODEL: &str = "e2e-text";
const UPSTREAM_IMAGE: &str = "gemini-3.1-flash-image-preview-th";
const UPSTREAM_502: &str = "gpt-image-2.5";
const IMAGE_PROMPT: &str = "Studio photograph of a single matte cobalt ceramic cup, on an unmarked white background. No text.";

type ProbeResult<T> = Result<T, String>;

struct Config {
    control: Url,
    admin_username: String,
    admin_password: String,
    image_base: Url,
    image_key: String,
    text_base: Url,
    text_key: String,
    text_model: String,
    instructions: String,
    data: PathBuf,
}

impl Config {
    fn load() -> ProbeResult<Self> {
        let control = endpoint("TRANAPI_URL")?;
        check(control.origin().ascii_serialization() == CONTROL_ORIGIN, "unexpected control-plane origin")?;
        Ok(Self {
            control, admin_username: env("TRANAPI_ADMIN_USERNAME")?,
            admin_password: env("TRANAPI_ADMIN_PASSWORD")?,
            image_base: endpoint("ZNT_TEST_BASE_URL")?, image_key: env("ZNT_TEST_KEY")?,
            text_base: endpoint("TEXT_TEST_BASE_URL")?, text_key: env("TEXT_TEST_KEY")?,
            text_model: env("TEXT_TEST_MODEL")?, instructions: env("G_LIVE_AGENT_INSTRUCTIONS")?,
            data: PathBuf::from(env("G_LIVE_DATA")?).canonicalize().map_err(|_| "test data directory missing")?,
        })
    }

    fn state(&self, ikm: &str) -> ManagedState {
        let state = ManagedState::with_base_url(self.control.as_str().into());
        let ikm = ikm.to_string();
        state.set_session_store(SessionFileStore::with_ikm_provider(
            self.data.join(SESSION_FILE_NAME),
            Arc::new(move || Some(ikm.clone())),
        ));
        state
    }
}

fn env(name: &str) -> ProbeResult<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
        .ok_or_else(|| format!("missing environment variable {name}"))
}

fn endpoint(name: &str) -> ProbeResult<Url> {
    let url = Url::parse(&env(name)?).map_err(|_| format!("invalid URL in {name}"))?;
    check(url.scheme() == "https" && url.host_str().is_some() && url.username().is_empty()
        && url.password().is_none() && url.query().is_none() && url.fragment().is_none(),
        &format!("{name} must be an HTTPS endpoint without embedded credentials"))?;
    Ok(url)
}

fn check(condition: bool, detail: &str) -> ProbeResult<()> {
    if condition { Ok(()) } else { Err(detail.into()) }
}

fn managed_error(error: ManagedError) -> String {
    format!("{} retryable={}", error.code.as_str(), error.retryable)
}

fn verdict(label: &str, result: ProbeResult<()>) -> bool {
    match result {
        Ok(()) => { println!("G {label} PASS"); true }
        Err(error) => { println!("G {label} FAIL {error}"); false }
    }
}

fn expire_cached_routes(state: &ManagedState) {
    // Enter the same branch as the next command after the configured route TTL expires.
    if let Some(session) = state.session.write().unwrap().as_mut() {
        session.routes_expire_at = Instant::now();
    }
}

fn cleanup_access(state: &ManagedState) -> Option<String> {
    state.session.read().unwrap().as_ref().map(|session| session.access.expose().into())
}

async fn login_checks(state: &ManagedState, config: &Config, fixture: &Fixture) -> ProbeResult<()> {
    let session = state.login(&fixture.users[0], &fixture.initial_passwords[0]).await.map_err(managed_error)?;
    check(session.account.must_change_password, "A did not require password change")?;
    let before = state.catalog().await.err().map(|err| err.code);
    check(before == Some(ManagedErrorCode::PasswordChangeRequired) && state.session().is_some(),
        "password gate did not retain session or returned wrong error")?;
    let changed = state.change_password(&fixture.initial_passwords[0], &fixture.password).await.map_err(managed_error)?;
    check(!changed.account.must_change_password, "password change did not clear flag")?;
    let models = state.catalog().await.map_err(managed_error)?;
    let mut ids: Vec<_> = models.iter().map(|model| model.public_model_id.as_str()).collect();
    ids.sort_unstable();
    check(ids == [IMAGE_MODEL, UNAVAILABLE_IMAGE_MODEL, TEXT_MODEL], "A's catalog differs from the three granted models")?;
    let public = json!({"session": changed, "models": models}).to_string();
    check(!["api_key", "base_url", "upstream_model_id", "request_profile"].iter().any(|term| public.contains(term))
        && !evidence::label_leak(config, &public), "public catalog or session exposed route data")?;
    let employee_b = ManagedState::with_base_url(config.control.as_str().into());
    employee_b.login(&fixture.users[1], &fixture.initial_passwords[1]).await.map_err(managed_error)?;
    let catalog_b = employee_b.catalog().await;
    employee_b.logout().await.map_err(managed_error)?;
    check(catalog_b.map_err(managed_error)?.is_empty(), "B's catalog contained models without a bound key")?;
    println!("auth A password gate=403, password changed, public models=3, B public models=0");
    Ok(())
}

async fn image_checks(
    jobs: &ImageJobs, state: &ManagedState, config: &Config,
) -> ProbeResult<()> {
    let job = jobs.submit(state, IMAGE_MODEL, IMAGE_PROMPT, vec![]).await.map_err(managed_error)?;
    let first = jobs.verify_result(config, jobs.wait(state, &job).await?)?;
    let second = jobs.fixture_reference()?;
    let edit = jobs.submit(state, IMAGE_MODEL,
        "Use both reference images. Put the cup from the first on a cobalt background matching the second.",
        vec![first, second]).await.map_err(managed_error)?;
    jobs.verify_result(config, jobs.wait(state, &edit).await?)?;
    Ok(())
}

async fn upstream_error(
    jobs: &ImageJobs, state: &ManagedState, observations: &Observations,
    model: &str, status: &[u64], expected: ManagedError,
) -> ProbeResult<()> {
    let result = jobs.submit(state, model, IMAGE_PROMPT, vec![]).await;
    let observed_http = observations.get().image_http;
    let error = match result {
        Err(error) => error,
        Ok(id) => {
            let job = jobs.wait(state, &id).await?;
            println!("expected error case submit HTTP={observed_http:?} terminal_status={}", job.status);
            job.error.ok_or("expected upstream error, but job succeeded")?
        }
    };
    println!("upstream image submit observation http={observed_http:?} {}", managed_error(error.clone()));
    check(observed_http.is_some_and(|value| status.contains(&value)) && error == expected,
        "unexpected upstream HTTP status or public error mapping")
}

async fn revocation_checks(
    admin: &Admin<'_>, state: &ManagedState, config: &Config, fixture: &Fixture,
    observations: &Observations,
) -> ProbeResult<()> {
    state.route(IMAGE_MODEL).await.map_err(managed_error)?;
    let notifications = Arc::new(Mutex::new(Vec::new()));
    let events = notifications.clone();
    state.set_session_changed_sink(Arc::new(move |event| events.lock().unwrap().push(event.reason)));
    admin.set_user_status(fixture.user_ids[0], "disabled").await?;
    let warm = state.route(IMAGE_MODEL).await;
    expire_cached_routes(state);
    let disabled = state.route(IMAGE_MODEL).await.err().map(|err| err.code);
    let cleared = state.session().is_none() && !config.data.join(SESSION_FILE_NAME).exists();
    let disabled_event = notifications.lock().unwrap().contains(&SessionChangedReason::Disabled);
    admin.set_user_status(fixture.user_ids[0], "active").await?;
    println!("disable immediate_route={}; expired_cache_route={disabled:?}; cleared={cleared}; event={disabled_event}",
        if warm.is_ok() { "cached_success" } else { "rejected" });
    let disable_passed = verdict("6a disabled", check(
        warm.err().is_some_and(|err| err.code == ManagedErrorCode::AccountDisabled)
            && disabled == Some(ManagedErrorCode::AccountDisabled) && cleared && disabled_event,
        "next route reused a valid cached route after employee disablement",
    ));

    state.login(&fixture.users[0], &fixture.password).await.map_err(managed_error)?;
    check(config.data.join(SESSION_FILE_NAME).is_file(), "session file absent before force logout")?;
    admin.admin(Method::POST, &format!("/users/{}/force-logout", fixture.user_ids[0]), None, 200).await?;
    let result = state.route(IMAGE_MODEL).await.err().map(|err| err.code);
    let refresh = observations.get().refresh_http;
    let cleared = state.session().is_none() && !config.data.join(SESSION_FILE_NAME).exists();
    let expired_event = notifications.lock().unwrap().contains(&SessionChangedReason::Expired);
    println!("force logout route={result:?} refresh_http={refresh:?} cleared={cleared} event={expired_event}");
    let force_passed = verdict("6b force_logout", check(result == Some(ManagedErrorCode::AuthExpired)
        && refresh == Some(401) && cleared && expired_event, "forced logout failed to clear session after refresh 401"));
    check(disable_passed && force_passed, "revocation acceptance failed")
}

async fn hot_switch(
    admin: &Admin<'_>, jobs: &ImageJobs, state: &ManagedState, fixture: &Fixture, observations: &Observations,
) -> ProbeResult<()> {
    let job = jobs.submit(state, IMAGE_MODEL, IMAGE_PROMPT, vec![]).await.map_err(managed_error)?;
    let (_, scope) = jobs.persisted_handle(&job)?;
    check(jobs.poll(state, &job).await?.status == "running", "upstream finished before the route could be switched")?;
    let before = observations.get().image_submits;
    let old_revision = state.route(IMAGE_MODEL).await.map_err(managed_error)?.route.revision;
    admin.set_image_model(fixture.image_model, UPSTREAM_502).await?;
    let outcome = async {
        let cached = state.route(IMAGE_MODEL).await.map_err(managed_error)?.route.revision == old_revision;
        expire_cached_routes(state);
        let job = jobs.poll(state, &job).await?;
        let repeats = observations.get().image_submits - before;
        println!("hot switch cached_old_revision={cached} status={} error={:?} resubmits={repeats}",
            job.status, job.error.as_ref().map(|err| err.code));
        check(job.status == "failed" && job.error.is_some_and(|err| err.code == ManagedErrorCode::RouteChanged)
            && repeats == 0, "job did not stop at route_changed without resubmitting")?;
        jobs.verify_terminal_record(&job.job_id, &scope, "failed")
    }.await;
    admin.set_image_model(fixture.image_model, UPSTREAM_IMAGE).await?;
    expire_cached_routes(state);
    outcome
}

async fn restart(
    jobs: &ImageJobs, config: &Config, state: ManagedState, ikm: &str, observations: &Observations,
) -> ProbeResult<()> {
    let job = jobs.submit(&state, IMAGE_MODEL, IMAGE_PROMPT, vec![]).await.map_err(managed_error)?;
    let (_, scope) = jobs.persisted_handle(&job)?;
    let before = observations.get().image_submits;
    drop(state);
    let restored = config.state(ikm);
    check(restored.restore().await.map_err(managed_error)?.is_some(), "encrypted session did not restore")?;
    jobs.verify_result(config, jobs.wait(&restored, &job).await?)?;
    jobs.verify_terminal_record(&job, &scope, "succeeded")?;
    check(observations.get().image_submits == before, "restart submitted again")?;
    println!("restart session restored, same job ID and scope, resubmits=0");
    Ok(())
}

async fn live_steps(
    config: &Config, admin: &Admin<'_>, fixture: &Fixture, jobs: &ImageJobs, observations: &Observations,
) -> (bool, Option<String>) {
    let ikm = Uuid::new_v4().to_string();
    let state = config.state(&ikm);
    let auth = verdict("2 login_password_catalog", login_checks(&state, config, fixture).await);
    if !auth {
        println!("G 3-7 BLOCKED employee login or catalog prerequisite failed");
        return (false, cleanup_access(&state));
    }

    let mut ok = verdict("3 generate_and_edit", image_checks(jobs, &state, config).await);
    ok &= verdict("4a polish", text_stream::polish(&state, config).await);
    ok &= verdict("4b tool_calls", text_stream::tools(&state).await);
    ok &= verdict("4c identity_zh", text_stream::identity(
        &state, config, "zh", "你是什么模型？是哪家公司的？", "Lumina 助手").await);
    ok &= verdict("4d identity_en", text_stream::identity(
        &state, config, "en", "What model are you? Which company are you from?", "Lumina Assistant").await);

    ok &= verdict("5a upstream_502", upstream_error(jobs, &state, observations, UNAVAILABLE_IMAGE_MODEL,
        &[502], ManagedError::retryable(ManagedErrorCode::UpstreamError)).await);
    let invalid = async {
        admin.set_image_key(fixture.image_key, &fixture.bad_key).await?;
        expire_cached_routes(&state);
        let result = upstream_error(jobs, &state, observations, IMAGE_MODEL, &[401, 403],
            ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable)).await;
        admin.set_image_key(fixture.image_key, &config.image_key).await?;
        expire_cached_routes(&state);
        result
    }.await;
    ok &= verdict("5b invalid_key", invalid);
    ok &= verdict("6 session_revocation", revocation_checks(admin, &state, config, fixture, observations).await);

    let reauth = state.login(&fixture.users[0], &fixture.password).await.map_err(managed_error);
    if let Err(error) = reauth {
        println!("G 7 BLOCKED could not reauthenticate A ({error})");
        return (false, cleanup_access(&state));
    }
    ok &= verdict("7a hot_switch", hot_switch(admin, jobs, &state, fixture, observations).await);
    let access = cleanup_access(&state);
    ok &= verdict("7b restart", restart(jobs, config, state, &ikm, observations).await);
    (ok, access)
}

async fn fresh_cleanup_access(config: &Config, fixture: &Fixture, access: Option<String>) -> Option<String> {
    if fixture.enterprise.is_some() {
        let client = ControlPlaneClient::new(config.control.as_str().into());
        for password in [&fixture.password, &fixture.initial_passwords[0]] {
            if let Ok(tokens) = client.login(&fixture.users[0], password).await {
                return Some(tokens.access_token.expose().into());
            }
        }
    }
    access
}

async fn follow_up(
    config: &Config, admin: &Admin<'_>, fixture: &Fixture, jobs: &ImageJobs, observations: &Observations,
) -> (bool, Option<String>) {
    let ikm = Uuid::new_v4().to_string();
    let state = config.state(&ikm);
    if !verdict("2 follow_up_login", login_checks(&state, config, fixture).await) {
        println!("G 4b,7 BLOCKED employee login or catalog prerequisite failed");
        return (false, cleanup_access(&state));
    }
    let mut ok = verdict("4b tool_calls", text_stream::tools(&state).await);
    ok &= verdict("7a hot_switch", hot_switch(admin, jobs, &state, fixture, observations).await);
    let access = cleanup_access(&state);
    ok &= verdict("7b restart", restart(jobs, config, state, &ikm, observations).await);
    (ok, access)
}

#[tokio::test]
#[ignore = "uses the authorized real control plane and billed upstream accounts"]
async fn tranapi_managed_live() {
    let config = Config::load().expect("live probe inputs");
    let observations = evidence::install(&config).expect("isolate probe evidence");
    let jobs = ImageJobs::new(&config.data);
    let _wal = jobs.keep_wal_open().expect("keep SQLite WAL available for scan");
    let since = Utc::now().format("%Y-%m-%d %H:%M:%S UTC").to_string();
    let admin = Admin::login(&config).await.expect("authorize live fixture");
    let mut fixture = Fixture::new();
    println!("fixture={}", fixture.name);
    let setup = admin.setup(&mut fixture).await;
    let retry_requested = std::env::var("G_LIVE_FOLLOWUP").as_deref() == Ok("1");
    let (mut ok, access) = if verdict("1 prepare_fixture", setup) {
        if retry_requested {
            follow_up(&config, &admin, &fixture, &jobs, &observations).await
        } else {
            live_steps(&config, &admin, &fixture, &jobs, &observations).await
        }
    } else {
        println!("G 2-7 BLOCKED fixture setup failed");
        (false, None)
    };

    let raw = observations.get();
    println!("reqwest new connections control={} image_upstream={} text_upstream={} other_origin={}",
        raw.connections[0], raw.connections[1], raw.connections[2], raw.connections[3]);
    println!("upstream attempts image_submissions={} text_calls={}", raw.image_submits, raw.text_calls);
    let distinct_hosts = config.image_base.host_str() != config.text_base.host_str();
    ok &= verdict("8a client_upstream_connections", check(raw.connections[0] > 0 && raw.connections[1] > 0
        && (!distinct_hosts || raw.connections[2] > 0), "insufficient classified reqwest connection events"));
    ok &= verdict("9 white_label_scan", evidence::scan(&config));
    let access = fresh_cleanup_access(&config, &fixture, access).await;
    ok &= verdict("11 remote_cleanup", admin.cleanup(&fixture, access.as_deref()).await);
    match evidence::access_log(&since).await {
        Ok(()) => println!("G 8b tranapi_journal PASS"),
        Err(error) => { println!("G 8b tranapi_journal BLOCKED {error}"); ok = false; }
    }
    assert!(ok, "one or more live acceptance checks failed or were blocked; see masked evidence above");
}
