use std::path::Path;
use std::time::{Duration, SystemTime};

const KEEP_DAYS: u64 = 14;
const LOG_PREFIX: &str = "lumina.log.";

pub fn cleanup_old_logs(dir: &Path) {
    cleanup_old_logs_with_keep(dir, KEEP_DAYS);
}

fn cleanup_old_logs_with_keep(dir: &Path, keep_days: u64) {
    let cutoff = SystemTime::now()
        .checked_sub(Duration::from_secs(keep_days * 24 * 60 * 60))
        .unwrap_or(SystemTime::UNIX_EPOCH);

    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = match path.file_name().and_then(|n| n.to_str()) {
            Some(n) => n,
            None => continue,
        };
        if !name.starts_with(LOG_PREFIX) {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        if modified < cutoff {
            let _ = std::fs::remove_file(&path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, File};
    use uuid::Uuid;

    #[test]
    fn cleans_only_expired_lumina_log_files() {
        let dir = std::env::temp_dir().join(format!("lumina-cleanup-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let old_log = dir.join("lumina.log.2020-01-01");
        let fresh_log = dir.join("lumina.log.2099-01-01");
        let unrelated = dir.join("other.log.2020-01-01");

        File::create(&old_log).unwrap();
        File::create(&fresh_log).unwrap();
        File::create(&unrelated).unwrap();

        let expired_time = SystemTime::now() - Duration::from_secs(30 * 24 * 60 * 60);
        File::options()
            .write(true)
            .open(&old_log)
            .unwrap()
            .set_modified(expired_time)
            .unwrap();
        File::options()
            .write(true)
            .open(&unrelated)
            .unwrap()
            .set_modified(expired_time)
            .unwrap();

        cleanup_old_logs(&dir);

        assert!(!old_log.exists(), "expired lumina.log.* should be removed");
        assert!(fresh_log.exists(), "recent lumina.log.* should be preserved");
        assert!(unrelated.exists(), "unrelated files should be preserved");

        let _ = fs::remove_dir_all(&dir);
    }
}