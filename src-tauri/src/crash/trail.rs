//! Fixed-size per-run slots. A partial last write cannot spoil the other records.
//! Independent cursors prevent healthy activity and idle samples evicting faults.
use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    path::Path,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Manager};

const SLOT: usize = 320;
const ACTIONS: usize = 48;
const FAULTS: usize = 16;
const SAMPLES: usize = 16;
const MAX_BYTES: usize = SLOT * (ACTIONS + FAULTS + SAMPLES);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Action {
    ProjectOpen,
    SafeOpen,
    CanvasReady,
    ImageImport,
    ImagePreview,
    ImageGenerate,
    VideoGenerate,
    ModelOpen,
    ProjectClose,
    Export,
    Agent,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Category {
    Type,
    Range,
    Reference,
    Syntax,
    Uri,
    Abort,
    Network,
    Quota,
    Other,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Fault {
    category: Category,
    line: u32,
    column: u32,
    #[serde(deserialize_with = "bundle")]
    bundle: String,
}

fn bundle<'de, D: serde::Deserializer<'de>>(de: D) -> Result<String, D::Error> {
    static ASSET: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,96}\.js$").unwrap());
    let value = String::deserialize(de)?;
    if !value.is_empty() && !ASSET.is_match(&value) {
        return Err(serde::de::Error::custom("invalid script identifier"));
    }
    Ok(value)
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub(crate) enum RuntimeEvent {
    Action { action: Action },
    Error(Fault),
    Rejection(Fault),
    React(Fault),
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    ms: i64,
    rss_mib: Option<u64>,
    event: Option<RuntimeEvent>,
}

pub(super) struct Trail {
    file: File,
    action: usize,
    fault: usize,
    sample: usize,
}

impl Trail {
    pub(super) fn create(path: &Path) -> io::Result<Self> {
        Ok(Self {
            file: File::create_new(path.with_extension("trail"))?,
            action: 0,
            fault: 0,
            sample: 0,
        })
    }

    fn push(&mut self, event: Option<RuntimeEvent>) -> io::Result<()> {
        let (cursor, base, capacity) = match event {
            None => (&mut self.sample, ACTIONS + FAULTS, SAMPLES),
            Some(RuntimeEvent::Action { .. }) => (&mut self.action, 0, ACTIONS),
            _ => (&mut self.fault, ACTIONS, FAULTS),
        };
        let entry = Entry {
            ms: Utc::now().timestamp_millis(),
            rss_mib: super::host_rss_mib(),
            event,
        };
        let mut buf = [b' '; SLOT];
        serde_json::to_writer(&mut buf[..], &entry)?;
        self.file
            .seek(SeekFrom::Start(((base + *cursor) * SLOT) as u64))?;
        self.file.write_all(&buf)?;
        *cursor = (*cursor + 1) % capacity;
        if base == ACTIONS {
            self.file.sync_data()?;
        }
        Ok(())
    }
}

pub(super) fn read(path: &Path) -> io::Result<Vec<String>> {
    let path = path.with_extension("trail");
    match path.symlink_metadata() {
        Ok(metadata) if !metadata.is_file() => return Err(io::Error::other("invalid trail")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
        Ok(_) => (),
    }
    let mut bytes = Vec::new();
    File::open(path)?
        .take(MAX_BYTES as u64)
        .read_to_end(&mut bytes)?;
    let mut lines = Vec::new();
    for slot in bytes.chunks_exact(SLOT) {
        if slot[0] == 0 {
            continue;
        }
        // A hard kill can leave a torn slot. Never forward bytes from disk verbatim.
        let Ok(entry) = serde_json::from_slice::<Entry>(slot) else {
            continue;
        };
        let Some(time) = chrono::DateTime::from_timestamp_millis(entry.ms) else {
            continue;
        };
        let details = match entry.event {
            Some(event) => serde_json::to_string(&event)?,
            None => "memory".to_owned(),
        };
        let rss = entry
            .rss_mib
            .map(|n| format!(" rss_mib={n}"))
            .unwrap_or_default();
        lines.push(format!(
            "{} {details}{rss}",
            time.format("%Y-%m-%dT%H:%M:%S%.6fZ")
        ));
    }
    Ok(lines)
}

fn record(trail: &Mutex<Trail>, event: Option<RuntimeEvent>) -> io::Result<()> {
    trail
        .lock()
        .map_err(|_| io::Error::other("unavailable journal"))?
        .push(event)
}

#[tauri::command]
pub(crate) async fn record_runtime_event(
    app: AppHandle,
    event: RuntimeEvent,
) -> Result<(), String> {
    let run = app
        .try_state::<super::RunLog>()
        .ok_or("diagnostics unavailable")?;
    record(&run.trail, Some(event)).map_err(|e| e.to_string())
}

pub(crate) fn monitor(app: &AppHandle) {
    let Some(run) = app.try_state::<super::RunLog>() else {
        return;
    };
    let trail = Arc::downgrade(&run.trail);
    tauri::async_runtime::spawn(async move {
        while let Some(journal) = trail.upgrade() {
            if let Err(error) = record(&journal, None) {
                tracing::warn!("memory journal unavailable: {error}");
                break;
            }
            drop(journal);
            tokio::time::sleep(Duration::from_secs(30)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn faults_survive_rotation_and_untrusted_or_partial_slots_are_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.events");
        let mut journal = Trail::create(&path).unwrap();
        for kind in ["error", "rejection", "react"] {
            let event = serde_json::json!({"kind":kind,"category":"type","line":22,"column":5,"bundle":"app-2a.js"});
            journal
                .push(Some(serde_json::from_value(event).unwrap()))
                .unwrap();
        }
        for _ in 0..150 {
            journal
                .push(Some(RuntimeEvent::Action {
                    action: Action::SafeOpen,
                }))
                .unwrap();
            journal.push(None).unwrap();
        }
        assert_eq!(journal.file.metadata().unwrap().len(), MAX_BYTES as u64);
        journal.file.rewind().unwrap();
        journal.file.write_all(b"private project").unwrap();
        journal.file.set_len(MAX_BYTES as u64 - 1).unwrap();
        let lines = read(&path).unwrap();
        assert_eq!(lines.len(), ACTIONS - 1 + 3 + SAMPLES - 1);
        let text = lines.join("\n");
        assert!(!text.contains("private"));
        for label in [
            "safe-open",
            "react",
            "rejection",
            "error",
            "app-2a.js",
            "memory",
        ] {
            assert!(text.contains(label));
        }
        #[cfg(any(windows, target_os = "macos"))]
        assert!(text.contains("rss_mib="));
    }

    #[test]
    fn rejects_arbitrary_strings_and_extra_fields_before_storage() {
        for event in [
            r#"{"kind":"error","category":"type","line":2,"column":3,"bundle":"/private/name.js"}"#,
            r#"{"kind":"react","category":"secret","line":1,"column":2,"bundle":""}"#,
            r#"{"kind":"action","action":"project-open","message":"secret"}"#,
            r#"{"kind":"action","action":"token"}"#,
        ] {
            assert!(serde_json::from_str::<RuntimeEvent>(event).is_err());
        }
    }
}
