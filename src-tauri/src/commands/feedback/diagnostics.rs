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

static CANVAS_CHECK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^canvas check (size=[0-9]{1,10}x[0-9]{1,10} bytes=[0-9]{1,20}(?: rss_mib=[0-9]{1,14})?)$",
    )
    .unwrap()
});

fn frontend_activity(message: &str) -> &'static str {
    const EVENTS: &[(&str, &str)] = &[
        (
            "[imageData] resource limit exceeded",
            " image-resource-limit",
        ),
        (
            "[imageData] createNodeImagePreview tauri-source failed",
            " preview-fallback",
        ),
        (
            "[imageData] prepareNodeImage tauri-source failed",
            " prepare-fallback",
        ),
        (
            "[canvas-image-preview] unable to backfill image data",
            " preview-backfill-failed",
        ),
        (
            "[GenerationJob] Failed to create image preview",
            " generation-preview-failed",
        ),
        ("[GenerationJob] poll failed", " image-poll-failed"),
        (
            "[GenerationJob] embed storyboard metadata failed",
            " storyboard-metadata-failed",
        ),
        ("[VideoJob] poll", " video-poll-failed"),
        ("[VideoJob] Failed to auto-save", " video-save-failed"),
        ("[ImageMatting] poll failed", " matting-poll-failed"),
        ("[ImageMatting] alpha scan blocked", " matting-scan-blocked"),
        ("[Model3dJob] poll failed", " model-poll-failed"),
        (
            "[Model3dViewer] webgl context unavailable",
            " webgl-unavailable",
        ),
        ("[Model3dViewer] model load failed", " model-load-failed"),
        (
            "[Model3dViewer] preview capture persist failed",
            " model-preview-failed",
        ),
        ("[StoryboardMetadata]", " storyboard-metadata-failed"),
        (
            "[NodeActionToolbar] background removal failed",
            " background-removal-failed",
        ),
        ("[Agent] stream error", " agent-stream-error"),
        (
            "Skip restoring oversized history payload",
            " oversized-history",
        ),
        ("failed to notify frontend readiness", " readiness-failed"),
        ("failed to get runtime system info", " system-info-failed"),
        (
            "Failed to remove app update progress listener",
            " updater-listener-failed",
        ),
        (
            "Timed out while flushing pending project persistence",
            " persistence-timeout",
        ),
        (
            "Window is closing after project persistence failed",
            " persistence-failed",
        ),
    ];
    EVENTS
        .iter()
        .find_map(|(prefix, activity)| message.starts_with(prefix).then_some(*activity))
        .unwrap_or("")
}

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
    let message = captures[4].trim_end();
    let activity = match message {
        _ if module == "frontend" => frontend_activity(message),
        "canvas image rejected: bytes" if module == "image" => " rejected-bytes",
        "canvas image rejected: dimensions" if module == "image" => " rejected-dimensions",
        "canvas image rejected: decoded-bytes" if module == "image" => " rejected-decoded-bytes",
        s if module == "image" && s.starts_with("canvas check ") => {
            if let Some(metrics) = CANVAS_CHECK.captures(s) {
                return Some(format!(
                    "{} {} image canvas-check {}",
                    &captures[1], &captures[2], &metrics[1]
                ));
            }
            ""
        }
        s if s.starts_with("create_image_display_tiers done:") => " tiers-ready",
        s if s.starts_with("prepare_node_image done") => " prepared",
        s if s.starts_with("generated image persisted") => " generated-persisted",
        s if s.starts_with("submitting managed image job") => " submit",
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
        // Reserve space for faults before filling the remaining budget with recent activity.
        let mut records: Vec<_> = lines.filter_map(record).enumerate().collect();
        if records.len() > RECORDS_PER_FILE {
            records.sort_by_cached_key(|(index, line)| {
                let priority = match line.split_whitespace().nth(1) {
                    Some("ERROR") => 0,
                    Some("WARN") => 1,
                    _ => 2,
                };
                (priority, std::cmp::Reverse(*index))
            });
            records.truncate(RECORDS_PER_FILE);
            records.sort_unstable_by_key(|(index, _)| *index);
        }
        let records = records.into_iter().map(|(_, line)| line);
        logs.extend(records);
    }
    logs.extend(crate::crash::recent_runs(dir)?);
    if logs.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "no diagnostic records",
        ));
    }
    Ok(logs.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn important_records_survive_a_burst_of_routine_messages() {
        let dir = tempfile::tempdir().unwrap();
        let stamp = "2026-12-18T08:19:22.548842Z";
        let mut data = format!("{stamp} ERROR frontend: [Agent] stream error secret\n{stamp} WARN frontend: [GenerationJob] poll failed photo.jpg\n");
        data.push_str(&format!("{stamp} INFO lumina_lib: private\n").repeat(1000));
        fs::write(dir.path().join("lumina.log.2026-12-18"), data).unwrap();
        let log = recent_logs(dir.path()).unwrap();
        assert!(log.contains("ERROR frontend agent-stream-error"));
        assert!(log.contains("WARN frontend image-poll-failed"));
        assert!(!log.contains("secret") && !log.contains("photo.jpg"));
        assert!(log.lines().count() <= RECORDS_PER_FILE);
    }

    #[test]
    fn exported_warnings_and_decode_checks_keep_only_operation_and_numeric_metrics() {
        let dir = tempfile::tempdir().unwrap();
        let stamp = "2026-12-18T08:19:22.548842Z";
        fs::write(
            dir.path().join("lumina.log.2026-12-18"),
            format!(
                "{stamp} WARN frontend: [canvas-image-preview] unable to backfill image data ns=private data=signed_url\n\
                {stamp} WARN frontend: [GenerationJob] poll failed ns=secret\n\
                {stamp} WARN frontend: [imageData] resource limit exceeded ns=private\n\
                {stamp} INFO lumina_lib::commands::image: canvas check size=8192x4096 bytes=123456 rss_mib=89\n\
                {stamp} WARN lumina_lib::commands::image: canvas image rejected: decoded-bytes\n\
                {stamp} INFO lumina_lib::commands::image: canvas check size=8192x4096 bytes=secret\n\
                {stamp} WARN frontend: canvas image rejected: bytes"
            ),
        )
        .unwrap();
        assert_eq!(
            recent_logs(dir.path()).unwrap(),
            format!(
                "{stamp} WARN frontend preview-backfill-failed\n\
                {stamp} WARN frontend image-poll-failed\n\
                {stamp} WARN frontend image-resource-limit\n\
                {stamp} INFO image canvas-check size=8192x4096 bytes=123456 rss_mib=89\n\
                {stamp} WARN image rejected-decoded-bytes\n\
                {stamp} INFO image\n\
                {stamp} WARN frontend"
            )
        );
    }
}
