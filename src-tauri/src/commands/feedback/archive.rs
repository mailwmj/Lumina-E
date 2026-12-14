use super::{feedback_diagnostics, FeedbackError};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use tempfile::NamedTempFile;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

fn save_zip(directory: &Path, filename: &str, diagnostics: &str) -> io::Result<PathBuf> {
    std::fs::create_dir_all(directory)?;
    let path = directory.join(filename);
    let mut file = NamedTempFile::new_in(directory)?;
    let mut zip = ZipWriter::new(file.as_file_mut());
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    zip.start_file("diagnostics.log", options)?;
    zip.write_all(diagnostics.as_bytes())?;
    zip.finish()?.sync_all()?;
    file.persist_noclobber(&path).map_err(|err| err.error)?;
    Ok(path)
}

#[tauri::command]
pub(crate) async fn download_feedback_logs(app: AppHandle) -> Result<PathBuf, FeedbackError> {
    let directory = app
        .path()
        .download_dir()
        .map_err(|_| FeedbackError::LogSaveFailed)?;
    let diagnostics = feedback_diagnostics(app).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let now = chrono::Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
        save_zip(&directory, &format!("Lumina-logs-{now}.zip"), &diagnostics)
            .map_err(|_| FeedbackError::LogSaveFailed)
    })
    .await
    .map_err(|_| FeedbackError::LogSaveFailed)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Read;

    #[test]
    fn zip_contains_only_the_filtered_log_and_preserves_existing_exports() {
        let dir = tempfile::tempdir().unwrap();
        let source = "2026-12-14T10:00:00Z ERROR frontend: private details";
        fs::write(dir.path().join("lumina.log.2026-12-14"), source).unwrap();
        let log = super::super::diagnostics::recent_logs(dir.path()).unwrap();
        let downloads = dir.path().join("downloads");
        let name = "Lumina-logs-test.zip";
        let path = save_zip(&downloads, name, &log).unwrap();
        assert_eq!(path, downloads.join(name));
        assert_eq!(
            save_zip(&downloads, name, "replacement")
                .unwrap_err()
                .kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read_dir(downloads).unwrap().count(), 1);
        let mut archive = zip::ZipArchive::new(fs::File::open(path).unwrap()).unwrap();
        assert_eq!(archive.len(), 1);
        let mut entry = archive.by_name("diagnostics.log").unwrap();
        assert_eq!(entry.compression(), CompressionMethod::Deflated);
        let mut text = String::new();
        entry.read_to_string(&mut text).unwrap();
        assert_eq!(text, "2026-12-14T10:00:00Z ERROR frontend");
    }
}
