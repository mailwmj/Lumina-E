use std::{
    future::Future,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::{Error as UpdaterError, Update, UpdaterExt};
use tracing::warn;

use crate::canvas_agent::CanvasAgentManager;

const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const PROGRESS_EVENT: &str = "app-update-progress";

type PluginResult<T> = tauri_plugin_updater::Result<T>;
pub(crate) type AppUpdateState = UpdateState<Update>;

#[derive(Serialize)]
pub(crate) struct AppUpdateInfo {
    version: String,
    notes: Option<String>,
}

impl From<&Update> for AppUpdateInfo {
    fn from(update: &Update) -> Self {
        Self {
            version: update.version.clone(),
            notes: update.body.clone(),
        }
    }
}

#[derive(Clone, Serialize)]
struct Progress {
    downloaded: u64,
    total: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AppUpdateError {
    UpdateNetwork,
    UpdateSignature,
    UpdateNotAvailable,
    UpdateNotReady,
    UpdateInstallFailed,
}

fn report_failure(operation: &str, code: AppUpdateError, kind: &str) -> AppUpdateError {
    warn!(operation, ?code, kind, "App update failed");
    code
}

fn plugin_failure(operation: &str, code: AppUpdateError, error: UpdaterError) -> AppUpdateError {
    use UpdaterError::*;
    let (code, kind) = match error {
        Minisign(_) | Base64(_) | SignatureUtf8(_) | SignedVersionMismatch { .. }
        | MissingSignedVersion => (AppUpdateError::UpdateSignature, "signature"),
        Reqwest(_) | Network(_) => (code, "transport"),
        Io(_) => (code, "io"),
        Serialization(_) | Semver(_) | TargetNotFound(_) | TargetsNotFound(_) | ReleaseNotFound => {
            (code, "manifest")
        }
        _ => (code, "updater"),
    };
    report_failure(operation, code, kind)
}

enum Phase<U> {
    Empty,
    Offered(Arc<U>),
    Downloading(Arc<U>),
    Ready(Arc<U>, Vec<u8>),
    Installing(Arc<U>),
}

pub(crate) struct UpdateState<U> {
    phase: Mutex<Phase<U>>,
    check_gate: tokio::sync::Mutex<()>,
}

impl<U> Default for UpdateState<U> {
    fn default() -> Self {
        Self {
            phase: Mutex::new(Phase::Empty),
            check_gate: tokio::sync::Mutex::new(()),
        }
    }
}

impl<U> UpdateState<U> {
    async fn check(
        &self,
        fetch: impl Future<Output = PluginResult<Option<U>>>,
        describe: impl Fn(&U) -> AppUpdateInfo,
    ) -> Result<Option<AppUpdateInfo>, AppUpdateError> {
        let _check = self.check_gate.lock().await;
        if let Phase::Downloading(active) | Phase::Installing(active) = &*self.phase.lock().unwrap() {
            return Ok(Some(describe(active)));
        }
        let candidate = fetch
            .await
            .map_err(|err| plugin_failure("check", AppUpdateError::UpdateNetwork, err))?;
        let mut phase = self.phase.lock().unwrap();
        // A download or install may have claimed the candidate during the network request.
        if let Phase::Downloading(active) | Phase::Installing(active) = &*phase {
            return Ok(Some(describe(active)));
        }
        let Some(candidate) = candidate else {
            *phase = Phase::Empty;
            return Ok(None);
        };
        let info = describe(&candidate);
        if let Phase::Ready(active, _) = &*phase {
            let ready = describe(active);
            if ready.version == info.version {
                return Ok(Some(ready));
            }
        }
        *phase = Phase::Offered(Arc::new(candidate));
        Ok(Some(info))
    }

    async fn download<Fut>(
        &self,
        fetch: impl FnOnce(Arc<U>) -> Fut,
    ) -> Result<(), AppUpdateError>
    where
        Fut: Future<Output = PluginResult<Vec<u8>>>,
    {
        let update = {
            let mut phase = self.phase.lock().unwrap();
            let update = match &*phase {
                Phase::Empty => return Err(AppUpdateError::UpdateNotAvailable),
                Phase::Offered(update) => Arc::clone(update),
                Phase::Downloading(_) | Phase::Ready(..) | Phase::Installing(_) => return Ok(()),
            };
            *phase = Phase::Downloading(Arc::clone(&update));
            update
        };
        match fetch(Arc::clone(&update)).await {
            Ok(bytes) => {
                *self.phase.lock().unwrap() = Phase::Ready(update, bytes);
                Ok(())
            }
            Err(err) => {
                *self.phase.lock().unwrap() = Phase::Offered(update);
                Err(plugin_failure("download", AppUpdateError::UpdateNetwork, err))
            }
        }
    }

    fn install(
        &self,
        stop: impl FnOnce(),
        apply: impl FnOnce(&U, &[u8]) -> PluginResult<()>,
    ) -> Result<(), AppUpdateError> {
        let (update, bytes) = {
            let mut phase = self.phase.lock().unwrap();
            let Phase::Ready(update, bytes) = &mut *phase else {
                return Err(AppUpdateError::UpdateNotReady);
            };
            let update = Arc::clone(update);
            let bytes = std::mem::take(bytes);
            *phase = Phase::Installing(Arc::clone(&update));
            (update, bytes)
        };
        stop();
        if let Err(err) = apply(&update, &bytes) {
            *self.phase.lock().unwrap() = Phase::Ready(update, bytes);
            return Err(plugin_failure("install", AppUpdateError::UpdateInstallFailed, err));
        }
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn check_app_update(
    app: AppHandle,
    state: State<'_, AppUpdateState>,
) -> Result<Option<AppUpdateInfo>, AppUpdateError> {
    state
        .check(
            async {
                let builder = app.updater_builder().timeout(CHECK_TIMEOUT);
                #[cfg(windows)]
                let builder = builder.on_before_exit(move || {
                    // Windows exits inside the installer, bypassing Tauri's RunEvent::Exit.
                    if let Some(run) = app.try_state::<crate::crash::RunLog>() {
                        run.finish();
                    }
                    app.cleanup_before_exit();
                });
                builder.build()?.check().await
            },
            |update| update.into(),
        )
        .await
}

#[tauri::command]
pub(crate) async fn download_app_update(
    app: AppHandle,
    state: State<'_, AppUpdateState>,
) -> Result<(), AppUpdateError> {
    state
        .download(|update| async move {
            let mut update = (*update).clone();
            update.timeout = Some(DOWNLOAD_TIMEOUT);
            let mut downloaded = 0;
            let mut next_progress = Instant::now();
            let mut delivery_failed = false;
            update
                .download(
                    |chunk, total| {
                        downloaded += chunk as u64;
                        let now = Instant::now();
                        if delivery_failed || (now < next_progress && total != Some(downloaded)) {
                            return;
                        }
                        next_progress = now + PROGRESS_INTERVAL;
                        if app.emit_to("main", PROGRESS_EVENT, Progress { downloaded, total }).is_err() {
                            delivery_failed = true;
                            warn!(operation = "download", kind = "progress_delivery", "App update progress could not be delivered");
                        }
                    },
                    || {},
                )
                .await
        })
        .await
}

#[tauri::command]
pub(crate) async fn install_app_update_and_restart(app: AppHandle) -> Result<(), AppUpdateError> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppUpdateState>();
        let manager = app.state::<CanvasAgentManager>();
        state.install(
            || manager.stop(),
            |update, bytes| {
                let result = update.install(bytes);
                if result.is_err() {
                    #[cfg(windows)]
                    if let Some(run) = app.try_state::<crate::crash::RunLog>() {
                        run.install_failed();
                    }
                    manager.resume_after_failed_update();
                }
                result
            },
        )?;
        // On Windows the installer owns relaunch; a successful install exits inside the plugin.
        app.restart()
    })
    .await
    .map_err(|_| report_failure("install", AppUpdateError::UpdateInstallFailed, "worker"))?
}

#[cfg(test)]
mod tests;
