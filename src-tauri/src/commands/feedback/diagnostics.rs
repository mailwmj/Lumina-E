use regex::Regex;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::LazyLock;

const TAIL_BYTES: u64 = 256 * 1024;
const RECORDS_PER_FILE: usize = 200;

static ANSI: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\x1b\[[0-9;]*m").unwrap());
static RECORD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z)\s+(INFO|WARN|ERROR)\s+(frontend|lumina_lib(?:::[a-z0-9_]+)*):\s+(.*)$").unwrap()
});

// Raw messages, fields and even error stacks can contain project paths or signed URLs.
fn record(line: &str) -> Option<String> {
    let clean = ANSI.replace_all(line, "");
    let captures = RECORD.captures(&clean)?;
    let module = match &captures[3] {
        "frontend" => "frontend",
        "lumina_lib" => "desktop",
        "lumina_lib::commands::image" => "image",
        "lumina_lib::commands::image_display_tiers" => "preview",
        "lumina_lib::commands::updater" => "updater",
        "lumina_lib::commands::project_state" => "project",
        "lumina_lib::managed::agent_stream" => "agent",
        "lumina_lib::managed::control_plane" => "connection",
        "lumina_lib::managed::session_file" | "lumina_lib::managed::state" => "account",
        "lumina_lib::commands::ai" => "generation",
        _ => "backend",
    };
    let activity = match &captures[4] {
        s if s.starts_with("Lumina starting...") => " start",
        s if s.starts_with("session_id = ") => " window-created",
        s if s.starts_with("main page loaded") => " page-loaded",
        s if s.starts_with("frontend_ready received") => " frontend-ready",
        s if s.starts_with("frontend_ready timeout") => " frontend-timeout",
        s if s.starts_with("failed to show main window") => " window-show-failed",
        s if s.starts_with("Canvas Agent unavailable") => " agent-unavailable",
        s if s.starts_with("Loading image from:") => " load-image",
        s if s.starts_with("App update failed") => " update-failed",
        _ => "",
    };
    Some(format!(
        "{} {} {module}{activity}",
        &captures[1], &captures[2]
    ))
}

pub(super) fn recent_logs(dir: &Path) -> io::Result<String> {
    let mut paths = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(date) = name.to_str().and_then(|n| n.strip_prefix("lumina.log.")) else {
            continue;
        };
        if date.len() == 10
            && chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_ok()
            && entry.file_type()?.is_file()
        {
            paths.push(entry.path());
        }
    }
    paths.sort_unstable();
    let mut logs = Vec::new();
    for path in paths.iter().rev().take(2).rev() {
        let mut file = File::open(path)?;
        let offset = file.metadata()?.len().saturating_sub(TAIL_BYTES);
        file.seek(SeekFrom::Start(offset))?;
        let mut bytes = Vec::new();
        file.take(TAIL_BYTES).read_to_end(&mut bytes)?;
        let text = String::from_utf8_lossy(&bytes);
        let mut lines = text.lines();
        if offset > 0 {
            lines.next();
        }
        let mut records: Vec<_> = lines
            .rev()
            .filter_map(record)
            .take(RECORDS_PER_FILE)
            .collect();
        records.reverse();
        logs.extend(records);
    }
    if logs.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "no diagnostic records",
        ));
    }
    Ok(logs.join("\n"))
}
