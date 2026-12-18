//! Synchronous diagnostics for failures that can bypass the tracing worker.
use chrono::Utc;
use regex::Regex;
use std::{
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
};
use uuid::Uuid;

#[cfg(any(windows, test))]
pub(crate) mod application_error;
#[cfg(any(windows, test))]
pub(crate) mod native;
pub(crate) mod trail;
#[cfg(windows)]
mod webview;
#[cfg(windows)]
pub(crate) use webview::{host_rss_mib, watch};

#[cfg(target_os = "macos")]
fn host_rss_mib() -> Option<u64> {
    let mut info = std::mem::MaybeUninit::<libc::proc_taskinfo>::uninit();
    let size = std::mem::size_of_val(&info) as i32;
    // The kernel fills one proc_taskinfo for our own PID. Ignore short reads.
    unsafe {
        let n = libc::proc_pidinfo(
            libc::getpid(),
            libc::PROC_PIDTASKINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        );
        if n != size {
            return None;
        }
        Some(info.assume_init().pti_resident_size / (1024 * 1024))
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn host_rss_mib() -> Option<u64> {
    None
}

pub(crate) fn memory_snapshot() -> String {
    host_rss_mib()
        .map(|n| format!("rss_mib={n}"))
        .unwrap_or_default()
}

const PREFIX: &str = "lumina.log.run-";
const TAIL_BYTES: u64 = 16 * 1024;
const RECENT_RUNS: usize = 16;

// Export only known markers, numeric measurements and a hashed source location.
// A panic's payload and source path can both contain sensitive information.
static MARKER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z ",
        r"(?:start|clean-exit|install-failed|panic(?: site=[a-f0-9]{8} line=[0-9]{1,10})?|webview-watch-failed|",
        r"webview-failed kind=(?:browser|renderer|renderer-hung|subframe|gpu|other)",
        r" reason=(?:unknown|unexpected|unresponsive|terminated|crashed|launch-failed|out-of-memory|profile-deleted)",
        r"(?: exit=-?[0-9]{1,10})?(?: rss_mib=[0-9]{1,14})?)$"
    )).unwrap()
});

pub(crate) struct RunLog {
    // Held until the OS closes the handle, including on abnormal process termination.
    lock: File,
    events: Arc<File>,
    trail: Arc<std::sync::Mutex<trail::Trail>>,
}

impl Drop for RunLog {
    fn drop(&mut self) {
        // A forked child may still own a duplicate until exec closes it.
        if let Err(error) = self.lock.unlock() {
            tracing::warn!("failed to release diagnostic session lock: {error}");
        }
    }
}

fn append(mut file: &File, event: &str) -> io::Result<()> {
    let line = format!(
        "{} {}\n",
        Utc::now().format("%Y-%m-%dT%H:%M:%S%.6fZ"),
        event.trim_end()
    );
    file.write_all(line.as_bytes())?;
    file.sync_data()
}

impl RunLog {
    pub(crate) fn start(dir: &Path) -> io::Result<Self> {
        let path = dir.join(format!("{PREFIX}{}.events", Uuid::new_v4().simple()));
        // Keep the lock separate: Windows can deny even read access to a locked file.
        let lock = File::create_new(path.with_extension("lock"))?;
        lock.try_lock().map_err(io::Error::from)?;
        let trail = Arc::new(std::sync::Mutex::new(trail::Trail::create(&path)?));
        let events = Arc::new(File::create_new(&path)?);
        append(&events, "start")?;
        Ok(Self {
            lock,
            trail,
            events,
        })
    }

    pub(crate) fn install(dir: &Path) -> io::Result<Self> {
        let log = Self::start(dir)?;
        let events = log.events.clone();
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let marker = match info.location() {
                Some(location) => format!(
                    "panic site={:08x} line={}",
                    crc32fast::hash(location.file().as_bytes()),
                    location.line()
                ),
                None => "panic".to_owned(),
            };
            // Never panic recursively if the disk is full or has been disconnected.
            if let Err(error) = append(&events, &marker) {
                eprintln!("failed to record panic: {error}");
            }
            previous(info);
        }));
        Ok(log)
    }

    #[cfg(any(windows, test))]
    pub(crate) fn install_failed(&self) {
        if let Err(error) = append(&self.events, "install-failed") {
            tracing::warn!("failed to record installer failure: {error}");
        }
    }

    pub(crate) fn allow_summary(&self, consent: Uuid) -> io::Result<()> {
        append(
            &self.events,
            &format!("share {} {}", consent.simple(), env!("CARGO_PKG_VERSION")),
        )
    }

    pub(crate) fn finish(&self) {
        if let Err(error) = append(&self.events, "clean-exit") {
            tracing::warn!("failed to record exit: {error}");
        }
    }
}

fn read_events(path: &Path) -> io::Result<(&'static str, String)> {
    // The empty lock can age out before the journal if a session lasts over 14 days.
    // Shared probes also keep concurrent exports from mistaking each other for a live app.
    let status = match File::open(path.with_extension("lock")) {
        Ok(lock) => match lock.try_lock_shared() {
            Ok(()) => "no-clean-exit",
            Err(fs::TryLockError::WouldBlock) => "active",
            Err(fs::TryLockError::Error(error)) => return Err(error),
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => "unknown",
        Err(error) => return Err(error),
    };
    let mut file = File::open(path)?;
    let offset = file.metadata()?.len().saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(offset))?;
    let mut bytes = Vec::new();
    file.take(TAIL_BYTES).read_to_end(&mut bytes)?;
    Ok((status, String::from_utf8_lossy(&bytes).into_owned()))
}

fn read_run(path: &Path) -> io::Result<String> {
    let (status, text) = read_events(path)?;
    let mut markers = text
        .lines()
        .filter(|line| MARKER.is_match(line))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let state = if markers
        .iter()
        .rev()
        .find(|line| line.ends_with(" clean-exit") || line.ends_with(" install-failed"))
        .is_some_and(|line| line.ends_with(" clean-exit"))
    {
        "clean"
    } else {
        status
    };
    match trail::read(path) {
        Ok(entries) => markers.extend(entries),
        Err(_) => markers.push("runtime trail-unavailable".into()),
    }
    markers.sort_by(|a, b| a.get(..27).cmp(&b.get(..27)));
    Ok(format!("runtime {state}\n{}", markers.join("\n")))
}

fn run_paths(dir: &Path) -> io::Result<Vec<PathBuf>> {
    let mut runs = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(id) = name
            .to_str()
            .and_then(|s| s.strip_prefix(PREFIX)?.strip_suffix(".events"))
        else {
            continue;
        };
        if id.len() == 32
            && id.bytes().all(|b| b.is_ascii_hexdigit())
            && entry.file_type()?.is_file()
        {
            runs.push((entry.metadata()?.modified()?, entry.path()));
        }
    }
    runs.sort_unstable();
    Ok(runs.into_iter().rev().map(|(_, path)| path).collect())
}

pub(crate) fn recent_runs(dir: &Path) -> io::Result<Vec<String>> {
    // Bound the scan even if the directory contains thousands of short launches.
    let mut reports = Vec::new();
    for path in run_paths(dir)?.iter().take(64) {
        if reports.len() >= RECENT_RUNS + 4 {
            break;
        }
        let run = match read_run(path) {
            Ok(run) => run,
            Err(_) => {
                reports.push("runtime unavailable".into());
                continue;
            }
        };
        if reports.len() < RECENT_RUNS
            || run.starts_with("runtime no-clean-exit")
            || run.contains(" webview-failed ")
            || run.contains(" panic")
            || run.contains(r#""kind":"react""#)
            || run.contains(r#""kind":"rejection""#)
            || run.contains(r#""kind":"error""#)
        {
            reports.push(run);
        }
    }
    Ok(reports)
}

// Only consider the last closed process and only markers written after opt-in.
// A fresh consent ID prevents re-enabling from sharing an earlier incident.
pub(crate) fn claim_failure(dir: &Path, consent: Uuid) -> io::Result<Option<String>> {
    let permission = format!(" share {} {}", consent.simple(), env!("CARGO_PKG_VERSION"));
    for path in run_paths(dir)?.iter().take(16) {
        let (status, text) = read_events(path)?;
        if status == "active" {
            continue;
        }
        if status == "unknown" {
            return Ok(None);
        }
        let mut allowed = false;
        let mut clean = false;
        let mut fault = None;
        for line in text.lines() {
            if line.get(27..) == Some(&permission) {
                allowed = true;
                fault = None;
                continue;
            }
            if !allowed || !MARKER.is_match(line) {
                continue;
            }
            let event = &line[28..];
            match event {
                "clean-exit" => clean = true,
                "install-failed" => clean = false,
                _ if event.starts_with("panic")
                    || event.starts_with("webview-failed kind=renderer ")
                    || event.starts_with("webview-failed kind=browser ") =>
                {
                    fault = Some(event.split(" rss_mib=").next().unwrap().to_owned());
                }
                _ => (),
            }
        }
        if !allowed || (clean && fault.is_none()) {
            return Ok(None);
        }
        // At most one attempt, even if two processes restart at the same time.
        match File::create_new(path.with_extension("claimed")) {
            Ok(_) => return Ok(Some(fault.unwrap_or_else(|| "no-clean-exit".to_owned()))),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Ok(None),
            Err(e) => return Err(e),
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sharing_is_prospective_revocable_redacted_and_at_most_once() {
        let dir = tempfile::tempdir().unwrap();
        let consent = Uuid::new_v4();
        let run = RunLog::start(dir.path()).unwrap();
        append(&run.events, "panic site=deadbeef line=5").unwrap();
        run.allow_summary(consent).unwrap();
        append(
            &run.events,
            "webview-failed kind=renderer reason=crashed exit=-1 rss_mib=512",
        )
        .unwrap();
        append(&run.events, "panic private").unwrap();
        assert_eq!(claim_failure(dir.path(), consent).unwrap(), None);
        drop(run);
        assert_eq!(claim_failure(dir.path(), Uuid::new_v4()).unwrap(), None);
        assert_eq!(
            claim_failure(dir.path(), consent).unwrap().as_deref(),
            Some("webview-failed kind=renderer reason=crashed exit=-1")
        );
        assert_eq!(claim_failure(dir.path(), consent).unwrap(), None);
        let log = recent_runs(dir.path()).unwrap().join("");
        assert!(!log.contains(&consent.simple().to_string()));
        assert!(!log.contains("private"));
    }

    #[test]
    fn no_automatic_report_for_old_or_unconsented_events_or_normal_exits() {
        for opted_in in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let run = RunLog::start(dir.path()).unwrap();
            let consent = Uuid::new_v4();
            append(&run.events, "panic site=deadbeef line=5").unwrap();
            if opted_in {
                run.allow_summary(consent).unwrap();
                run.finish();
            }
            drop(run);
            assert_eq!(claim_failure(dir.path(), consent).unwrap(), None);
        }
    }

    #[test]
    fn later_clean_sessions_do_not_evict_a_recent_abnormal_exit() {
        let dir = tempfile::tempdir().unwrap();
        let lost = RunLog::start(dir.path()).unwrap();
        append(&lost.events, "panic site=012345ab line=42").unwrap();
        lost.events
            .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(60))
            .unwrap();
        drop(lost);
        for _ in 0..20 {
            RunLog::start(dir.path()).unwrap().finish();
        }
        let runs = recent_runs(dir.path()).unwrap();
        assert!(runs
            .iter()
            .any(|r| r.contains("panic site=012345ab line=42")));
        assert!(runs.len() <= 20);
    }

    #[test]
    fn panic_in_child_process_leaves_a_redacted_marker_and_releases_the_lock() {
        const CHILD_DIR: &str = "LUMINA_PANIC_TEST_DIRECTORY";
        if let Some(dir) = std::env::var_os(CHILD_DIR) {
            let _run = RunLog::install(Path::new(&dir)).unwrap();
            panic!("private-panic-payload");
        }

        let dir = tempfile::tempdir().unwrap();
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "crash::tests::panic_in_child_process_leaves_a_redacted_marker_and_releases_the_lock"])
            .env(CHILD_DIR, dir.path())
            .output()
            .unwrap();
        assert!(!child.status.success());
        let runs = recent_runs(dir.path()).unwrap();
        assert_eq!(runs.len(), 1);
        assert!(runs[0].starts_with("runtime no-clean-exit\n"));
        assert!(runs[0].contains("panic site="));
        for file in fs::read_dir(dir.path()).unwrap() {
            let contents = fs::read_to_string(file.unwrap().path()).unwrap();
            assert!(!contents.contains("private-panic-payload"));
            assert!(!contents.contains("crash.rs"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_duplicate_file_descriptor_does_not_extend_session_lifetime() {
        let dir = tempfile::tempdir().unwrap();
        let run = RunLog::start(dir.path()).unwrap();
        let inherited = run.lock.try_clone().unwrap();
        drop(run);
        assert!(recent_runs(dir.path()).unwrap()[0].starts_with("runtime no-clean-exit"));
        drop(inherited);
    }

    #[test]
    fn failed_installer_cancels_the_early_exit_marker() {
        let dir = tempfile::tempdir().unwrap();
        let run = RunLog::start(dir.path()).unwrap();
        run.finish();
        run.install_failed();
        drop(run);
        assert!(recent_runs(dir.path()).unwrap()[0].starts_with("runtime no-clean-exit"));
    }

    #[test]
    fn expired_lock_does_not_block_export_or_imply_process_failure() {
        let dir = tempfile::tempdir().unwrap();
        drop(RunLog::start(dir.path()).unwrap());
        let lock = fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| path.extension().is_some_and(|ext| ext == "lock"))
            .unwrap();
        fs::remove_file(lock).unwrap();
        let runs = recent_runs(dir.path()).unwrap();
        assert_eq!(runs.len(), 1);
        assert!(runs[0].starts_with("runtime unknown\n"));
        assert!(runs[0].ends_with(" start"));
    }

    #[test]
    fn concurrent_windows_and_closed_runs_are_distinct_and_untrusted_text_is_filtered() {
        let dir = tempfile::tempdir().unwrap();
        let live = RunLog::start(dir.path()).unwrap();
        let clean = RunLog::start(dir.path()).unwrap();
        let lost = RunLog::start(dir.path()).unwrap();
        append(&lost.events, "panic site=012345ab line=42").unwrap();
        append(&lost.events, "panic token=secret").unwrap();
        append(
            &lost.events,
            "webview-failed kind=renderer reason=out-of-memory exit=-42 rss_mib=512",
        )
        .unwrap();
        clean.finish();
        drop(clean);
        drop(lost);
        let runs = recent_runs(dir.path()).unwrap();
        assert_eq!(runs.len(), 3);
        assert_eq!(
            runs.iter()
                .filter(|r| r.starts_with("runtime active\n"))
                .count(),
            1
        );
        assert!(runs
            .iter()
            .any(|r| r.starts_with("runtime clean\n") && r.ends_with(" clean-exit")));
        let unclean = runs
            .iter()
            .find(|r| r.starts_with("runtime no-clean-exit\n"))
            .unwrap();
        assert!(unclean.contains("panic site=012345ab line=42"));
        assert!(unclean.contains("kind=renderer reason=out-of-memory exit=-42 rss_mib=512"));
        assert!(!unclean.contains("secret"));
        live.finish();
    }
}
