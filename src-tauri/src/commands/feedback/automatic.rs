//! Explicit, per-install opt-in. No ordinary logs, dumps or screenshots are attached.
use super::sentry;
use crate::crash::RunLog;
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

fn preference(app: &AppHandle) -> Result<PathBuf, ()> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("crash-summary-v1"))
        .map_err(|_| ())
}

fn consent(path: &Path) -> io::Result<Option<Uuid>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let mut data = Vec::new();
    file.take(17).read_to_end(&mut data)?;
    Uuid::from_slice(&data)
        .map(Some)
        .map_err(|_| io::ErrorKind::InvalidData.into())
}

fn revoke(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn enable(path: &Path, run: &RunLog) -> io::Result<()> {
    let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(dir)?;
    let token = Uuid::new_v4();
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(token.as_bytes())?;
    file.as_file().sync_all()?;
    run.allow_summary(token)?;
    file.persist(path).map_err(|e| e.error)?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn crash_reporting(app: AppHandle) -> Result<Option<bool>, ()> {
    let enabled = consent(&preference(&app)?).map_err(|_| ())?.is_some();
    if !enabled && sentry::destination(option_env!("LUMINA_SENTRY_DSN")).is_err() {
        return Ok(None);
    }
    Ok(Some(enabled))
}

#[tauri::command]
pub(crate) async fn set_crash_reporting(app: AppHandle, enabled: bool) -> Result<(), ()> {
    let path = preference(&app)?;
    if !enabled {
        return revoke(&path).map_err(|_| ());
    }
    sentry::destination(option_env!("LUMINA_SENTRY_DSN")).map_err(|_| ())?;
    let run = app.try_state::<RunLog>().ok_or(())?;
    enable(&path, &run).map_err(|_| ())
}

pub(crate) fn on_start(app: &AppHandle) {
    let Ok(destination) = sentry::destination(option_env!("LUMINA_SENTRY_DSN")) else {
        return;
    };
    let (Some(run), Ok(path), Some(dir)) = (
        app.try_state::<RunLog>(),
        preference(app),
        crate::resolve_log_dir(app),
    ) else {
        return;
    };
    let Ok(Some(token)) = consent(&path) else {
        return;
    };
    if let Err(e) = run.allow_summary(token) {
        tracing::warn!("could not enable failure summaries: {e}");
        return;
    }
    tauri::async_runtime::spawn(async move {
        let result =
            tauri::async_runtime::spawn_blocking(move || crate::crash::claim_failure(&dir, token))
                .await;
        let signature = match result {
            Ok(Ok(Some(value))) => value,
            Ok(Ok(None)) => return,
            _ => {
                tracing::warn!("failure summary unavailable");
                return;
            }
        };
        if !matches!(consent(&path),Ok(Some(current)) if current==token) {
            return;
        }
        if let Err(err) = sentry::deliver(destination, sentry::failure_envelope(&signature)).await {
            tracing::warn!("failure summary delivery failed: {err:?}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_off_revoke_and_reenable_never_backfill_old_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("preference");
        assert!(consent(&path).unwrap().is_none());
        let run = RunLog::start(dir.path()).unwrap();
        enable(&path, &run).unwrap();
        let token = consent(&path).unwrap().unwrap();
        revoke(&path).unwrap();
        assert!(consent(&path).unwrap().is_none());
        drop(run);
        let next = RunLog::start(dir.path()).unwrap();
        enable(&path, &next).unwrap();
        let new_token = consent(&path).unwrap().unwrap();
        assert_ne!(token, new_token);
        assert_eq!(
            crate::crash::claim_failure(dir.path(), new_token).unwrap(),
            None
        );
        drop(next);
        assert_eq!(
            crate::crash::claim_failure(dir.path(), new_token)
                .unwrap()
                .as_deref(),
            Some("no-clean-exit")
        );
    }
}
