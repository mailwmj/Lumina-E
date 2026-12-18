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

#[cfg(any(windows, test))]
fn with_native_signatures(diagnostics: &str, folder: &Path, exe: &Path) -> String {
    let native = crate::crash::native::recent(folder, exe);
    format!("{diagnostics}\n{native}")
}

#[tauri::command]
pub(crate) async fn download_feedback_logs(app: AppHandle) -> Result<PathBuf, FeedbackError> {
    let directory = app
        .path()
        .download_dir()
        .map_err(|_| FeedbackError::LogSaveFailed)?;
    #[cfg(windows)]
    let dump_folder = app
        .path()
        .local_data_dir()
        .map(|dir| dir.join("CrashDumps"));
    let diagnostics = feedback_diagnostics(app).await?;
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        let diagnostics = match crate::crash::application_error::recent() {
            Ok(records) if records.is_empty() => diagnostics,
            Ok(records) => format!("{diagnostics}\n{records}"),
            Err(error) => format!(
                "{diagnostics}\nwindows application-error unavailable code=0x{:08x}",
                error.code().0
            ),
        };
        #[cfg(windows)]
        let diagnostics = match (dump_folder, std::env::current_exe()) {
            (Ok(folder), Ok(exe)) => with_native_signatures(&diagnostics, &folder, &exe),
            _ => format!("{diagnostics}\nwindows native-dump unavailable"),
        };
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

    #[test]
    fn downloaded_zip_contains_only_the_fault_signature_of_a_local_lumina_dump() {
        let dir = tempfile::tempdir().unwrap();
        let exe = r"C:\private\Lumina.exe";
        // A real MINIDUMP_HEADER and directories for ModuleListStream, ExceptionStream.
        let mut dump = vec![0u8; 336];
        let mut u32_at = |i: usize, n: u32| dump[i..i + 4].copy_from_slice(&n.to_le_bytes());
        for (at, value) in [
            (0, 0x504d444d),
            (4, 0xa793),
            (8, 2),
            (12, 32),
            (20, chrono::Utc::now().timestamp() as u32),
            (32, 4),
            (36, 112),
            (40, 56),
            (44, 6),
            (48, 168),
            (52, 168),
            (56, 1),
            (60, 0x14000000),
            (68, 0x20000),
            (80, 336),
            (84, 0xfeef04bd),
            (92, 2),
            (96, 76 << 16),
            (176, 0xc0000005),
            (192, 0x14001abc),
        ] {
            u32_at(at, value);
        }
        let utf16 = exe
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>();
        dump.extend_from_slice(&(utf16.len() as u32).to_le_bytes());
        dump.extend_from_slice(&utf16);
        dump.extend_from_slice(b"private-memory-not-for-export");
        fs::write(dir.path().join("Lumina.exe.456.dmp"), dump).unwrap();
        assert_eq!(
            crate::crash::native::recent(dir.path(), Path::new(r"C:\different\lumina.exe")),
            "windows native-dump unreadable-or-unverified"
        );
        let diagnostics = with_native_signatures("desktop start", dir.path(), Path::new(exe));
        let path = save_zip(dir.path(), "report.zip", &diagnostics).unwrap();
        let mut zip = zip::ZipArchive::new(fs::File::open(path).unwrap()).unwrap();
        assert_eq!(zip.len(), 1);
        let mut text = String::new();
        zip.by_name("diagnostics.log")
            .unwrap()
            .read_to_string(&mut text)
            .unwrap();
        assert!(text.contains("windows native-dump version=0.2.76.0 module=lumina.exe exception=0xc0000005 offset=0x1abc"), "{text}");
        assert!(!text.contains("private"));
        assert!(!text.contains("14001abc"));
    }
}
