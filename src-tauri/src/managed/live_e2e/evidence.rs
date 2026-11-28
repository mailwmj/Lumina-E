use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::Url;
use tracing::field::{Field, Visit};
use tracing::{Event, Subscriber};
use tracing_subscriber::layer::{Context, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{filter::LevelFilter, Layer};

use super::{check, Config, ProbeResult, UPSTREAM_502, UPSTREAM_IMAGE};

#[derive(Clone, Default)]
pub struct Observations(Arc<Mutex<Counters>>);

#[derive(Clone, Default)]
pub struct Counters {
    pub connections: [usize; 4],
    pub image_submits: usize,
    pub text_calls: usize,
    pub image_http: Option<u64>,
    pub refresh_http: Option<u64>,
}

pub fn install(config: &Config) -> ProbeResult<Observations> {
    let log = std::fs::File::create(config.data.join("lumina.log"))
        .map_err(|_| "could not open isolated app log")?;
    let observations = Observations::default();
    let observe = Observer {
        hosts: [
            config.control.host_str().unwrap().into(),
            config.image_base.host_str().unwrap().into(),
            config.text_base.host_str().unwrap().into(),
        ],
        observations: observations.clone(),
    };

    tracing_subscriber::registry()
        .with(tracing_subscriber::fmt::layer().with_ansi(false).with_writer(log).with_filter(LevelFilter::INFO))
        .with(observe.with_filter(tracing_subscriber::filter::filter_fn(|meta| {
            matches!(meta.target(), "log" | "reqwest::connect" | "lumina_lib::commands::ai"
                | "lumina_lib::ai::providers::openai" | "lumina_lib::managed::control_plane"
                | "lumina_lib::managed::agent_stream" | "lumina_lib::commands::text")
        })))
        .try_init()
        .map_err(|_| "could not install test tracing")?;
    Ok(observations)
}

impl Observations {
    pub fn get(&self) -> Counters {
        self.0.lock().unwrap().clone()
    }
}

struct Observer {
    hosts: [String; 3],
    observations: Observations,
}

#[derive(Default)]
struct Fields {
    message: String,
    event: String,
    stage: String,
    log_target: String,
    status: Option<u64>,
}

impl Visit for Fields {
    fn record_str(&mut self, field: &Field, value: &str) {
        match field.name() {
            "message" => self.message = value.into(),
            "event" => self.event = value.into(),
            "stage" => self.stage = value.into(),
            "log.target" => self.log_target = value.into(),
            _ => {}
        }
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        if matches!(field.name(), "status" | "http_status") {
            self.status = Some(value);
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            self.message = format!("{value:?}");
        }
    }
}

impl<S: Subscriber> Layer<S> for Observer {
    fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
        let target = event.metadata().target();
        let mut fields = Fields::default();
        event.record(&mut fields);
        let mut counters = self.observations.0.lock().unwrap();
        if target == "reqwest::connect" || fields.log_target == "reqwest::connect" {
            if let Some(destination) = fields.message.strip_prefix("starting new connection: ") {
                let url = Url::parse(destination.trim_matches('"')).ok();
                let host = url.as_ref().and_then(Url::host_str);
                // A shared upstream hostname can serve both capabilities.
                let index = host.and_then(|host| self.hosts.iter().position(|value| value == host)).unwrap_or(3);
                counters.connections[index] += 1;
            }
        } else if fields.message == "starting agent chat stream" || fields.message == "sending managed text chat request" {
            counters.text_calls += 1;
        } else if fields.event == "managed.control_plane.refresh" {
            counters.refresh_http = fields.status;
        } else if fields.stage == "submit" {
            if target == "lumina_lib::commands::ai" && fields.message == "submitting managed image job" {
                counters.image_submits += 1;
                counters.image_http = None;
            } else if target == "lumina_lib::ai::providers::openai" {
                counters.image_http = fields.status;
            }
        }
    }
}

pub fn forbidden(config: &Config) -> Vec<String> {
    let mut terms = vec![
        config.image_base.host_str().unwrap().to_string(),
        config.text_base.host_str().unwrap().to_string(),
        config.text_model.clone(),
        UPSTREAM_IMAGE.into(),
        UPSTREAM_502.into(),
        "deepseek".into(),
        "深度求索".into(),
        "zntcode".into(),
        "ai-media".into(),
    ];
    for key in [&config.image_key, &config.text_key] {
        terms.push(key.chars().take(12).collect());
        terms.push(key.to_string());
    }
    terms
}

pub fn label_leak(config: &Config, text: &str) -> bool {
    let text = text.to_lowercase();
    forbidden(config).iter().any(|term| text.contains(&term.to_lowercase()))
        || ["google", "openai", "gemini"].iter().any(|term| text.contains(term))
}

pub fn report_reply(config: &Config, language: &str, text: &str) {
    let sensitive = label_leak(config, text)
        || text.contains(&config.admin_password)
        || text.contains("tka_")
        || text.contains("tkr_");
    if sensitive {
        println!("agent identity {language} reply=[MASKED: sensitive or upstream term]");
    } else {
        println!("agent identity {language} reply={}", serde_json::Value::String(text.into()));
    }
}

pub fn scan(config: &Config) -> ProbeResult<()> {
    let terms = forbidden(config).join(",");
    let db = config.data.join("projects.db");
    let wal = config.data.join("projects.db-wal");
    let log = config.data.join("lumina.log");
    let session = config.data.join("session.bin");
    let mut failures = Vec::new();
    let files = [
        ("full_app_data", config.data.to_path_buf()),
        ("sqlite", db),
        ("wal", wal),
        ("log", log),
        ("encrypted_session", session),
        ("generated_images", config.data.join("projects")),
    ];
    for (label, path) in files {
        if !path.exists() {
            println!("scan {label} BLOCKED artifact absent");
            failures.push(label);
        } else if label == "wal" && path.metadata().map_or(true, |metadata| metadata.len() == 0) {
            println!("scan wal BLOCKED WAL has no frames");
            failures.push(label);
        } else if !scan_target(&path, label, &terms)? {
            failures.push(label);
        }
    }
    check(failures.is_empty(), &format!("scan failed or evidence absent in {}", failures.join(", ")))
}

fn scan_target(path: &Path, label: &str, terms: &str) -> ProbeResult<bool> {
    let output = Command::new("node")
        .arg(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../scripts/check-white-label.mjs"))
        .arg(path)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("WHITE_LABEL_EXTRA_TERMS", terms)
        .output()
        .map_err(|_| "white-label scanner could not start")?;
    // The scanner's diagnostics can include matching secret prefixes and surrounding bytes.
    // Emit only the count from its summary.
    match output.status.code() {
        Some(0) => println!("scan {label} PASS hits=0"),
        Some(1) => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let hits = stderr.strip_prefix("White-label scan FAILED: ")
                .and_then(|value| value.split_whitespace().next())
                .and_then(|value| value.parse::<usize>().ok());
            println!("scan {label} FAIL hits={hits:?}");
        }
        _ => println!("scan {label} BLOCKED scanner error (details suppressed)"),
    }
    Ok(output.status.success())
}

pub async fn access_log(since: &str) -> ProbeResult<()> {
    let mut ssh = tokio::process::Command::new("ssh");
    ssh.kill_on_drop(true)
        .args(["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "tokyo"])
        .arg(format!("journalctl -u tranapi --since '{since}' --no-pager"))
        .env_remove("TRANAPI_ADMIN_PASSWORD")
        .env_remove("ZNT_TEST_KEY")
        .env_remove("TEXT_TEST_KEY");
    let result = tokio::time::timeout(Duration::from_secs(20), ssh.output()).await
        .map_err(|_| "tranapi journal read timed out")?
        .map_err(|_| "tranapi journal access unavailable")?;
    check(result.status.success(), "tranapi journal access unavailable")?;
    let mut statuses = BTreeMap::new();
    let mut unclassified = 0;
    for line in String::from_utf8_lossy(&result.stdout).lines() {
        let Some(json_start) = line.find('{') else { continue };
        let Ok(event) = serde_json::from_str::<serde_json::Value>(&line[json_start..]) else { continue };
        let Some(path) = event["path"].as_str().or_else(|| event["req"]["url"].as_str()) else { continue };
        let Some(status) = event["status"].as_u64().or_else(|| event["statusCode"].as_u64())
            .or_else(|| event["res"]["statusCode"].as_u64()) else { continue };
        let path = path.split('?').next().unwrap();
        let family = if path.starts_with("/api/v1/admin/") {
            "admin"
        } else if path.starts_with("/api/v1/client/") {
            "client"
        } else if path == "/healthz" {
            "healthz"
        } else if path == "/" {
            "root"
        } else if path.starts_with("/assets/") {
            "static_asset"
        } else {
            unclassified += 1;
            "unclassified"
        };
        *statuses.entry((family, status)).or_insert(0) += 1;
    }
    println!("tranapi journal masked API family/status counts={statuses:?}");
    check(statuses.keys().any(|(family, _)| *family == "admin")
        && statuses.keys().any(|(family, _)| *family == "client"), "journal missing recognized client or admin access records")?;
    check(unclassified == 0, "shared journal contained unclassified paths")
}
