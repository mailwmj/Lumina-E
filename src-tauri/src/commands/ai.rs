use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager, State};
use tokio::sync::RwLock;
use tokio::task::AbortHandle;
use tracing::{info, warn};
use uuid::Uuid;

use crate::ai::error::managed_error_from_stored_code;
use crate::ai::generation_recovery::{
    clear_poll_recovery, schedule_transient_poll_retry, PollRecovery,
};
use crate::ai::providers::gemini::{poll_managed_gemini_image, submit_managed_gemini_image};
use crate::ai::providers::openai::{
    build_upstream_client, poll_managed_openai_image, submit_managed_openai_image,
    ImageRequestProfile, DEFAULT_OPENAI_ASYNC_TIMEOUT, DEFAULT_OPENAI_SYNC_TIMEOUT,
};
use crate::ai::{
    ManagedImageRequest, ManagedTaskHandle, ManagedTaskPollResult, ManagedTaskSubmission,
    VideoContentInput,
};
use crate::managed::{Adapter, ManagedError, ManagedErrorCode, ManagedState, Route};

const MANAGED_PROVIDER_ID: &str = "managed";

static ACTIVE_SYNC_JOBS: std::sync::OnceLock<Arc<RwLock<HashMap<String, AbortHandle>>>> =
    std::sync::OnceLock::new();

fn active_sync_jobs() -> &'static Arc<RwLock<HashMap<String, AbortHandle>>> {
    ACTIVE_SYNC_JOBS.get_or_init(|| Arc::new(RwLock::new(HashMap::new())))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum OutputScope {
    Project { project_id: String },
    BatchCrop { batch_id: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageJobInput {
    pub public_model_id: String,
    pub prompt: String,
    pub aspect_ratio: String,
    pub resolution: String,
    #[serde(default)]
    pub reference_images: Vec<String>,
    pub output_scope: OutputScope,
    #[serde(default)]
    pub extra_params: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicJobRecovery {
    pub retry_count: u32,
    pub next_retry_at: Option<i64>,
    pub requires_manual_requery: bool,
    pub last_error: Option<ManagedError>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicJob {
    pub job_id: String,
    pub status: String,
    pub local_path: Option<String>,
    pub error: Option<ManagedError>,
    pub recovery: Option<PublicJobRecovery>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedTaskMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    status_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    result_path: Option<String>,
}

#[derive(Debug)]
struct GenerationJobRecord {
    job_id: String,
    public_model_id: Option<String>,
    route_revision: Option<String>,
    output_scope: Option<String>,
    status: String,
    resumable: bool,
    external_task_id: Option<String>,
    external_task_meta_json: Option<String>,
    result: Option<String>,
    error: Option<String>,
    poll_retry_count: u32,
    next_poll_at: Option<i64>,
    recovery_requires_manual_requery: bool,
    recovery_error: Option<String>,
}

#[derive(Clone)]
pub(crate) struct JobRuntimeEnv {
    pub db_path: PathBuf,
    pub app_data_dir: PathBuf,
    pub temp_dir: PathBuf,
    pub sync_timeout: Duration,
    pub async_timeout: Duration,
}

impl JobRuntimeEnv {
    fn from_app(app: &AppHandle) -> Result<Self, ManagedError> {
        let app_data_dir = app
            .path()
            .app_data_dir()
            .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
        std::fs::create_dir_all(&app_data_dir)
            .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
        let temp_dir = app
            .path()
            .temp_dir()
            .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;

        Ok(Self {
            db_path: app_data_dir.join("projects.db"),
            app_data_dir,
            temp_dir,
            sync_timeout: DEFAULT_OPENAI_SYNC_TIMEOUT,
            async_timeout: DEFAULT_OPENAI_ASYNC_TIMEOUT,
        })
    }

    pub(crate) fn resolve_output_dir(&self, scope: &OutputScope) -> Result<PathBuf, ManagedError> {
        match scope {
            OutputScope::Project { project_id } => {
                validate_project_id(project_id)?;
                let dir = self
                    .app_data_dir
                    .join("projects")
                    .join(project_id)
                    .join("outputs/images");
                std::fs::create_dir_all(&dir)
                    .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?;
                Ok(dir)
            }
            OutputScope::BatchCrop { batch_id } => {
                let safe_batch_id = sanitize_batch_id(batch_id)?;
                let dir = self
                    .temp_dir
                    .join("lumina-batch-image-crop")
                    .join(safe_batch_id);
                std::fs::create_dir_all(&dir)
                    .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?;
                Ok(dir)
            }
        }
    }
}

fn validate_project_id(project_id: &str) -> Result<(), ManagedError> {
    let trimmed = project_id.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains('\0')
    {
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    }
    Ok(())
}

fn sanitize_batch_id(value: &str) -> Result<String, ManagedError> {
    let sanitized: String = value
        .chars()
        .filter(|character| {
            character.is_ascii_alphanumeric() || *character == '-' || *character == '_'
        })
        .take(80)
        .collect();
    if sanitized.is_empty() {
        Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput))
    } else {
        Ok(sanitized)
    }
}

fn validate_output_scope(scope: &OutputScope) -> Result<(), ManagedError> {
    match scope {
        OutputScope::Project { project_id } => validate_project_id(project_id),
        OutputScope::BatchCrop { batch_id } => sanitize_batch_id(batch_id).map(|_| ()),
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn ensure_generation_jobs_table(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS ai_generation_jobs (
          job_id TEXT PRIMARY KEY,
          provider_id TEXT NOT NULL,
          public_model_id TEXT,
          route_revision TEXT,
          output_scope TEXT,
          status TEXT NOT NULL,
          resumable INTEGER NOT NULL DEFAULT 0,
          external_task_id TEXT,
          external_task_meta_json TEXT,
          result TEXT,
          error TEXT,
          poll_retry_count INTEGER NOT NULL DEFAULT 0,
          next_poll_at INTEGER,
          recovery_requires_manual_requery INTEGER NOT NULL DEFAULT 0,
          recovery_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ai_generation_jobs_status ON ai_generation_jobs(status);
        CREATE INDEX IF NOT EXISTS idx_ai_generation_jobs_updated_at ON ai_generation_jobs(updated_at DESC);
        "#,
    )
    .map_err(|e| format!("Failed to initialize ai_generation_jobs table: {}", e))?;

    let mut stmt = conn
        .prepare("PRAGMA table_info(ai_generation_jobs)")
        .map_err(|e| format!("Failed to inspect ai_generation_jobs schema: {}", e))?;
    let columns = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| format!("Failed to read ai_generation_jobs schema: {}", e))?
        .collect::<Result<HashSet<_>, _>>()
        .map_err(|e| format!("Failed to collect ai_generation_jobs schema: {}", e))?;

    for (name, definition) in [
        ("poll_retry_count", "INTEGER NOT NULL DEFAULT 0"),
        ("next_poll_at", "INTEGER"),
        (
            "recovery_requires_manual_requery",
            "INTEGER NOT NULL DEFAULT 0",
        ),
        ("recovery_error", "TEXT"),
        ("public_model_id", "TEXT"),
        ("route_revision", "TEXT"),
        ("output_scope", "TEXT"),
    ] {
        if !columns.contains(name) {
            conn.execute_batch(&format!(
                "ALTER TABLE ai_generation_jobs ADD COLUMN {name} {definition}"
            ))
            .map_err(|e| format!("Failed to migrate ai_generation_jobs.{name}: {}", e))?;
        }
    }

    Ok(())
}

fn open_db_at(db_path: &Path) -> Result<Connection, ManagedError> {
    if let Some(parent) = db_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open(db_path)
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;

    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
    conn.pragma_update(None, "synchronous", "NORMAL")
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
    conn.pragma_update(None, "temp_store", "MEMORY")
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
    conn.pragma_update(None, "secure_delete", "ON")
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
    conn.busy_timeout(Duration::from_millis(3000))
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;

    ensure_generation_jobs_table(&conn)
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
    Ok(conn)
}

#[allow(clippy::too_many_arguments)]
fn insert_generation_job(
    db_path: &Path,
    job_id: &str,
    public_model_id: &str,
    route_revision: &str,
    output_scope_json: &str,
    status: &str,
    resumable: bool,
    external_task_id: Option<&str>,
    external_task_meta_json: Option<&str>,
    result: Option<&str>,
    error_code: Option<&str>,
) -> Result<(), ManagedError> {
    let conn = open_db_at(db_path)?;
    let now = now_ms();
    conn.execute(
        r#"
        INSERT INTO ai_generation_jobs (
          job_id,
          provider_id,
          public_model_id,
          route_revision,
          output_scope,
          status,
          resumable,
          external_task_id,
          external_task_meta_json,
          result,
          error,
          created_at,
          updated_at
        )
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
        "#,
        params![
            job_id,
            MANAGED_PROVIDER_ID,
            public_model_id,
            route_revision,
            output_scope_json,
            status,
            if resumable { 1_i64 } else { 0_i64 },
            external_task_id,
            external_task_meta_json,
            result,
            error_code,
            now,
            now
        ],
    )
    .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
    Ok(())
}

fn update_generation_job_terminal(
    db_path: &Path,
    job_id: &str,
    status: &str,
    local_path: Option<&str>,
    error_code: Option<&str>,
) -> Result<(), ManagedError> {
    let conn = open_db_at(db_path)?;
    conn.execute(
        r#"
        UPDATE ai_generation_jobs
        SET
          status = ?1,
          result = ?2,
          error = ?3,
          external_task_id = NULL,
          external_task_meta_json = NULL,
          poll_retry_count = 0,
          next_poll_at = NULL,
          recovery_requires_manual_requery = 0,
          recovery_error = NULL,
          updated_at = ?4
        WHERE job_id = ?5
        "#,
        params![status, local_path, error_code, now_ms(), job_id],
    )
    .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
    // Best-effort WAL truncate so cleared in-flight task ids do not linger in -wal frames.
    let _ = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
    Ok(())
}

fn update_generation_job_poll_recovery(
    db_path: &Path,
    job_id: &str,
    recovery: &PollRecovery,
) -> Result<(), ManagedError> {
    let conn = open_db_at(db_path)?;
    conn.execute(
        r#"
        UPDATE ai_generation_jobs
        SET
          poll_retry_count = ?1,
          next_poll_at = ?2,
          recovery_requires_manual_requery = ?3,
          recovery_error = ?4,
          updated_at = ?5
        WHERE job_id = ?6
        "#,
        params![
            i64::from(recovery.retry_count),
            recovery.next_poll_at,
            if recovery.requires_manual_requery {
                1_i64
            } else {
                0_i64
            },
            recovery.last_error,
            now_ms(),
            job_id,
        ],
    )
    .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
    Ok(())
}

fn clear_generation_job_poll_recovery(db_path: &Path, job_id: &str) -> Result<(), ManagedError> {
    update_generation_job_poll_recovery(db_path, job_id, &clear_poll_recovery())
}

fn touch_generation_job(db_path: &Path, job_id: &str) -> Result<(), ManagedError> {
    let conn = open_db_at(db_path)?;
    conn.execute(
        "UPDATE ai_generation_jobs SET updated_at = ?1 WHERE job_id = ?2",
        params![now_ms(), job_id],
    )
    .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
    Ok(())
}

fn get_generation_job(
    db_path: &Path,
    job_id: &str,
) -> Result<Option<GenerationJobRecord>, ManagedError> {
    let conn = open_db_at(db_path)?;
    let mut stmt = conn
        .prepare(
            r#"
            SELECT
              job_id,
              public_model_id,
              route_revision,
              output_scope,
              status,
              resumable,
              external_task_id,
              external_task_meta_json,
              result,
              error,
              poll_retry_count,
              next_poll_at,
              recovery_requires_manual_requery,
              recovery_error
            FROM ai_generation_jobs
            WHERE job_id = ?1
            LIMIT 1
            "#,
        )
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;

    let result = stmt.query_row(params![job_id], |row| {
        Ok(GenerationJobRecord {
            job_id: row.get(0)?,
            public_model_id: row.get(1)?,
            route_revision: row.get(2)?,
            output_scope: row.get(3)?,
            status: row.get(4)?,
            resumable: row.get::<_, i64>(5)? != 0,
            external_task_id: row.get(6)?,
            external_task_meta_json: row.get(7)?,
            result: row.get(8)?,
            error: row.get(9)?,
            poll_retry_count: row.get::<_, i64>(10)?.clamp(0, i64::from(u32::MAX)) as u32,
            next_poll_at: row.get(11)?,
            recovery_requires_manual_requery: row.get::<_, i64>(12)? != 0,
            recovery_error: row.get(13)?,
        })
    });

    match result {
        Ok(record) => Ok(Some(record)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(_) => Err(ManagedError::non_retryable(ManagedErrorCode::UpstreamError)),
    }
}

fn is_terminal_status(status: &str) -> bool {
    matches!(status, "succeeded" | "failed" | "cancelled")
}

fn public_job_from_record(record: &GenerationJobRecord) -> PublicJob {
    let error = record
        .error
        .as_deref()
        .map(|code| managed_error_from_stored_code(code, None));

    let recovery = (record.poll_retry_count > 0
        || record.next_poll_at.is_some()
        || record.recovery_requires_manual_requery
        || record.recovery_error.is_some())
    .then(|| PublicJobRecovery {
        retry_count: record.poll_retry_count,
        next_retry_at: record.next_poll_at,
        requires_manual_requery: record.recovery_requires_manual_requery,
        last_error: record
            .recovery_error
            .as_deref()
            .map(|code| managed_error_from_stored_code(code, Some(true))),
    });

    PublicJob {
        job_id: record.job_id.clone(),
        status: record.status.clone(),
        local_path: record.result.clone(),
        error,
        recovery,
    }
}

fn recover_generation_job_after_transient_poll_failure(
    db_path: &Path,
    record: &mut GenerationJobRecord,
    err: ManagedError,
) -> Result<PublicJob, ManagedError> {
    let code_str = err.code.as_str();
    let recovery = schedule_transient_poll_retry(
        record.job_id.as_str(),
        record.poll_retry_count,
        now_ms(),
        code_str,
    );
    warn!(
        job_id = record.job_id.as_str(),
        stage = "poll",
        attempt = recovery.retry_count,
        code = code_str,
        "retryable poll error"
    );
    update_generation_job_poll_recovery(db_path, record.job_id.as_str(), &recovery)?;
    record.poll_retry_count = recovery.retry_count;
    record.next_poll_at = recovery.next_poll_at;
    record.recovery_requires_manual_requery = recovery.requires_manual_requery;
    record.recovery_error = recovery.last_error;
    Ok(public_job_from_record(record))
}

async fn persist_completed_image_source(
    env: &JobRuntimeEnv,
    app: Option<&AppHandle>,
    route: &Route,
    public_model_id: &str,
    output_scope: &OutputScope,
    image_source: &str,
    job_id: &str,
) -> Result<String, ManagedError> {
    let output_dir = match (app, output_scope) {
        (Some(app_handle), OutputScope::BatchCrop { batch_id }) => {
            crate::commands::batch_image_crop::batch_cache_dir(app_handle, batch_id)
                .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?
        }
        _ => env.resolve_output_dir(output_scope)?,
    };

    crate::commands::image::download_and_persist_generated_image(
        route,
        image_source,
        output_dir,
        public_model_id,
        job_id,
        env.async_timeout,
    )
    .await
}

pub(crate) async fn submit_generate_image_job_with_env(
    env: JobRuntimeEnv,
    app: Option<AppHandle>,
    state: &ManagedState,
    input: ImageJobInput,
) -> Result<String, ManagedError> {
    if input.prompt.trim().is_empty() || input.public_model_id.trim().is_empty() {
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    }
    validate_output_scope(&input.output_scope)?;

    let snapshot = state.route(input.public_model_id.trim()).await?;
    let route = snapshot.route;
    if route.adapter == Adapter::OpenaiChat {
        return Err(ManagedError::non_retryable(
            ManagedErrorCode::ModelUnavailable,
        ));
    }

    let profile = ImageRequestProfile::from_route_value(route.adapter, &route.request_profile);
    if !input.reference_images.is_empty() && !profile.supports_reference_images {
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    }

    let job_id = Uuid::new_v4().to_string();
    let output_scope_json = serde_json::to_string(&input.output_scope)
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::InvalidInput))?;

    info!(
        job_id = job_id.as_str(),
        stage = "submit",
        "submitting managed image job"
    );

    let req = ManagedImageRequest {
        job_id: job_id.clone(),
        prompt: input.prompt,
        aspect_ratio: input.aspect_ratio,
        resolution: input.resolution,
        reference_images: input.reference_images,
        extra_params: input.extra_params,
    };

    match route.adapter {
        Adapter::OpenaiImage => {
            insert_generation_job(
                &env.db_path,
                job_id.as_str(),
                snapshot.public_model_id.as_str(),
                route.revision.as_str(),
                output_scope_json.as_str(),
                "running",
                false,
                None,
                None,
                None,
                None,
            )?;

            let spawned_env = env.clone();
            let spawned_job_id = job_id.clone();
            let spawned_public_model_id = snapshot.public_model_id.clone();
            let spawned_scope = input.output_scope.clone();
            let spawned_app = app.clone();
            let dispatch = tracing::dispatcher::get_default(|d| d.clone());

            let mut active_guard = active_sync_jobs().write().await;
            let handle = tokio::spawn(tracing::instrument::WithSubscriber::with_subscriber(
                async move {
                    let outcome = async {
                        let client = build_upstream_client(spawned_env.sync_timeout)?;
                        match submit_managed_openai_image(&client, &route, &req).await? {
                            ManagedTaskSubmission::Succeeded(image_source) => {
                                persist_completed_image_source(
                                    &spawned_env,
                                    spawned_app.as_ref(),
                                    &route,
                                    spawned_public_model_id.as_str(),
                                    &spawned_scope,
                                    image_source.as_str(),
                                    spawned_job_id.as_str(),
                                )
                                .await
                            }
                            ManagedTaskSubmission::Queued(_) => Err(ManagedError::retryable(
                                ManagedErrorCode::UpstreamError,
                            )),
                        }
                    }
                    .await;

                    let cancelled = get_generation_job(&spawned_env.db_path, spawned_job_id.as_str())
                        .ok()
                        .flatten()
                        .is_some_and(|rec| rec.status == "cancelled");

                    match outcome {
                        Ok(local_path) => {
                            if cancelled {
                                let _ = std::fs::remove_file(&local_path);
                            } else {
                                let _ = update_generation_job_terminal(
                                    &spawned_env.db_path,
                                    spawned_job_id.as_str(),
                                    "succeeded",
                                    Some(local_path.as_str()),
                                    None,
                                );
                            }
                        }
                        Err(err) => {
                            if !cancelled {
                                let _ = update_generation_job_terminal(
                                    &spawned_env.db_path,
                                    spawned_job_id.as_str(),
                                    "failed",
                                    None,
                                    Some(err.code.as_str()),
                                );
                            }
                        }
                    }

                    active_sync_jobs()
                        .write()
                        .await
                        .remove(spawned_job_id.as_str());
                },
                dispatch,
            ));

            active_guard.insert(job_id.clone(), handle.abort_handle());
            drop(active_guard);

            Ok(job_id)
        }
        Adapter::OpenaiImageAsync | Adapter::GeminiImage => {
            let client = build_upstream_client(env.async_timeout)?;
            let submission = match route.adapter {
                Adapter::OpenaiImageAsync => submit_managed_openai_image(&client, &route, &req).await?,
                Adapter::GeminiImage => submit_managed_gemini_image(&client, &route, &req).await?,
                _ => unreachable!(),
            };

            match submission {
                ManagedTaskSubmission::Queued(handle) => {
                    let meta = PersistedTaskMeta {
                        status_path: handle.status_path,
                        result_path: handle.result_path,
                    };
                    let meta_json = if meta.status_path.is_some() || meta.result_path.is_some() {
                        serde_json::to_string(&meta).ok()
                    } else {
                        None
                    };
                    insert_generation_job(
                        &env.db_path,
                        job_id.as_str(),
                        snapshot.public_model_id.as_str(),
                        route.revision.as_str(),
                        output_scope_json.as_str(),
                        "running",
                        true,
                        Some(handle.task_id.as_str()),
                        meta_json.as_deref(),
                        None,
                        None,
                    )?;
                    Ok(job_id)
                }
                ManagedTaskSubmission::Succeeded(image_source) => {
                    match persist_completed_image_source(
                        &env,
                        app.as_ref(),
                        &route,
                        snapshot.public_model_id.as_str(),
                        &input.output_scope,
                        image_source.as_str(),
                        job_id.as_str(),
                    )
                    .await
                    {
                        Ok(local_path) => {
                            insert_generation_job(
                                &env.db_path,
                                job_id.as_str(),
                                snapshot.public_model_id.as_str(),
                                route.revision.as_str(),
                                output_scope_json.as_str(),
                                "succeeded",
                                true,
                                None,
                                None,
                                Some(local_path.as_str()),
                                None,
                            )?;
                            Ok(job_id)
                        }
                        Err(err) => {
                            let _ = insert_generation_job(
                                &env.db_path,
                                job_id.as_str(),
                                snapshot.public_model_id.as_str(),
                                route.revision.as_str(),
                                output_scope_json.as_str(),
                                "failed",
                                true,
                                None,
                                None,
                                None,
                                Some(err.code.as_str()),
                            );
                            Err(err)
                        }
                    }
                }
            }
        }
        Adapter::OpenaiChat => Err(ManagedError::non_retryable(
            ManagedErrorCode::ModelUnavailable,
        )),
    }
}

pub(crate) async fn get_generate_image_job_with_env(
    env: JobRuntimeEnv,
    app: Option<AppHandle>,
    state: &ManagedState,
    job_id: String,
    force_poll_after_manual_requery: bool,
) -> Result<PublicJob, ManagedError> {
    let maybe_record = get_generation_job(&env.db_path, job_id.as_str())?;
    let Some(mut record) = maybe_record else {
        return Ok(PublicJob {
            job_id,
            status: "not_found".to_string(),
            local_path: None,
            error: Some(ManagedError::non_retryable(ManagedErrorCode::InvalidInput)),
            recovery: None,
        });
    };

    if is_terminal_status(record.status.as_str()) {
        return Ok(public_job_from_record(&record));
    }

    if !record.resumable {
        let is_active = active_sync_jobs()
            .read()
            .await
            .contains_key(record.job_id.as_str());
        if is_active {
            let _ = touch_generation_job(&env.db_path, record.job_id.as_str());
            return Ok(public_job_from_record(&record));
        }

        let err = ManagedError::retryable(ManagedErrorCode::UpstreamError);
        update_generation_job_terminal(
            &env.db_path,
            record.job_id.as_str(),
            "failed",
            None,
            Some(err.code.as_str()),
        )?;
        return Ok(PublicJob {
            job_id: record.job_id,
            status: "failed".to_string(),
            local_path: None,
            error: Some(err),
            recovery: None,
        });
    }

    if record.recovery_requires_manual_requery && !force_poll_after_manual_requery {
        return Ok(public_job_from_record(&record));
    }
    if !force_poll_after_manual_requery
        && record
            .next_poll_at
            .is_some_and(|next_poll_at| next_poll_at > now_ms())
    {
        return Ok(public_job_from_record(&record));
    }

    let (Some(task_id), Some(public_model_id), Some(route_revision), Some(output_scope_raw)) = (
        record.external_task_id.clone(),
        record.public_model_id.clone(),
        record.route_revision.clone(),
        record.output_scope.clone(),
    ) else {
        let err = ManagedError::non_retryable(ManagedErrorCode::UpstreamError);
        update_generation_job_terminal(
            &env.db_path,
            record.job_id.as_str(),
            "failed",
            None,
            Some(err.code.as_str()),
        )?;
        return Ok(PublicJob {
            job_id: record.job_id,
            status: "failed".to_string(),
            local_path: None,
            error: Some(err),
            recovery: None,
        });
    };

    let output_scope: OutputScope = match serde_json::from_str(&output_scope_raw) {
        Ok(scope) => scope,
        Err(_) => {
            let err = ManagedError::non_retryable(ManagedErrorCode::InvalidInput);
            update_generation_job_terminal(
                &env.db_path,
                record.job_id.as_str(),
                "failed",
                None,
                Some(err.code.as_str()),
            )?;
            return Ok(PublicJob {
                job_id: record.job_id,
                status: "failed".to_string(),
                local_path: None,
                error: Some(err),
                recovery: None,
            });
        }
    };

    let snapshot = match state
        .route_for_poll(public_model_id.as_str(), route_revision.as_str())
        .await
    {
        Ok(snapshot) => snapshot,
        Err(err) if err.code == ManagedErrorCode::RouteChanged => {
            warn!(
                job_id = record.job_id.as_str(),
                stage = "poll",
                code = ManagedErrorCode::RouteChanged.as_str(),
                "route revision changed during poll"
            );
            update_generation_job_terminal(
                &env.db_path,
                record.job_id.as_str(),
                "failed",
                None,
                Some(ManagedErrorCode::RouteChanged.as_str()),
            )?;
            return Ok(PublicJob {
                job_id: record.job_id,
                status: "failed".to_string(),
                local_path: None,
                error: Some(ManagedError::non_retryable(ManagedErrorCode::RouteChanged)),
                recovery: None,
            });
        }
        Err(err)
            if err.code == ManagedErrorCode::ControlPlaneUnavailable || err.retryable =>
        {
            return recover_generation_job_after_transient_poll_failure(
                &env.db_path,
                &mut record,
                err,
            );
        }
        Err(err) => {
            return Err(err);
        }
    };

    let persisted_meta = record
        .external_task_meta_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<PersistedTaskMeta>(raw).ok());
    let handle = ManagedTaskHandle {
        task_id,
        status_path: persisted_meta.as_ref().and_then(|m| m.status_path.clone()),
        result_path: persisted_meta.as_ref().and_then(|m| m.result_path.clone()),
    };

    let client = build_upstream_client(env.async_timeout)?;
    let poll_outcome = match snapshot.route.adapter {
        Adapter::OpenaiImageAsync => {
            poll_managed_openai_image(&client, &snapshot.route, record.job_id.as_str(), &handle)
                .await
        }
        Adapter::GeminiImage => {
            poll_managed_gemini_image(&client, &snapshot.route, record.job_id.as_str(), &handle)
                .await
        }
        Adapter::OpenaiImage | Adapter::OpenaiChat => Err(ManagedError::non_retryable(
            ManagedErrorCode::RouteChanged,
        )),
    };

    match poll_outcome {
        Ok(ManagedTaskPollResult::Running) => {
            clear_generation_job_poll_recovery(&env.db_path, record.job_id.as_str())?;
            record.poll_retry_count = 0;
            record.next_poll_at = None;
            record.recovery_requires_manual_requery = false;
            record.recovery_error = None;
            Ok(public_job_from_record(&record))
        }
        Ok(ManagedTaskPollResult::Succeeded(image_source)) => {
            match persist_completed_image_source(
                &env,
                app.as_ref(),
                &snapshot.route,
                public_model_id.as_str(),
                &output_scope,
                image_source.as_str(),
                record.job_id.as_str(),
            )
            .await
            {
                Ok(local_path) => {
                    let cancelled = get_generation_job(&env.db_path, record.job_id.as_str())
                        .ok()
                        .flatten()
                        .is_some_and(|rec| rec.status == "cancelled");
                    if cancelled {
                        let _ = std::fs::remove_file(&local_path);
                        return Ok(PublicJob {
                            job_id: record.job_id,
                            status: "cancelled".to_string(),
                            local_path: None,
                            error: Some(ManagedError::non_retryable(ManagedErrorCode::Cancelled)),
                            recovery: None,
                        });
                    }
                    update_generation_job_terminal(
                        &env.db_path,
                        record.job_id.as_str(),
                        "succeeded",
                        Some(local_path.as_str()),
                        None,
                    )?;
                    Ok(PublicJob {
                        job_id: record.job_id,
                        status: "succeeded".to_string(),
                        local_path: Some(local_path),
                        error: None,
                        recovery: None,
                    })
                }
                Err(err) => {
                    update_generation_job_terminal(
                        &env.db_path,
                        record.job_id.as_str(),
                        "failed",
                        None,
                        Some(err.code.as_str()),
                    )?;
                    Ok(PublicJob {
                        job_id: record.job_id,
                        status: "failed".to_string(),
                        local_path: None,
                        error: Some(err),
                        recovery: None,
                    })
                }
            }
        }
        Ok(ManagedTaskPollResult::Failed(err)) => {
            update_generation_job_terminal(
                &env.db_path,
                record.job_id.as_str(),
                "failed",
                None,
                Some(err.code.as_str()),
            )?;
            Ok(PublicJob {
                job_id: record.job_id,
                status: "failed".to_string(),
                local_path: None,
                error: Some(err),
                recovery: None,
            })
        }
        Err(err) if err.retryable => {
            recover_generation_job_after_transient_poll_failure(&env.db_path, &mut record, err)
        }
        Err(err) => {
            update_generation_job_terminal(
                &env.db_path,
                record.job_id.as_str(),
                "failed",
                None,
                Some(err.code.as_str()),
            )?;
            Ok(PublicJob {
                job_id: record.job_id,
                status: "failed".to_string(),
                local_path: None,
                error: Some(err),
                recovery: None,
            })
        }
    }
}

pub(crate) async fn retry_generate_image_job_with_env(
    env: JobRuntimeEnv,
    app: Option<AppHandle>,
    state: &ManagedState,
    job_id: String,
) -> Result<PublicJob, ManagedError> {
    let maybe_record = get_generation_job(&env.db_path, job_id.as_str())?;
    let Some(record) = maybe_record else {
        return Ok(PublicJob {
            job_id,
            status: "not_found".to_string(),
            local_path: None,
            error: Some(ManagedError::non_retryable(ManagedErrorCode::InvalidInput)),
            recovery: None,
        });
    };

    if !record.resumable {
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    }
    if is_terminal_status(record.status.as_str()) {
        return Ok(public_job_from_record(&record));
    }
    if !record.recovery_requires_manual_requery {
        return Ok(public_job_from_record(&record));
    }

    get_generate_image_job_with_env(env, app, state, job_id, true).await
}

pub(crate) async fn cancel_generate_image_job_with_env(
    env: &JobRuntimeEnv,
    job_id: String,
) -> Result<(), ManagedError> {
    let maybe_record = get_generation_job(&env.db_path, job_id.as_str())?;
    let Some(record) = maybe_record else {
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    };

    if is_terminal_status(record.status.as_str()) {
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    }

    update_generation_job_terminal(
        &env.db_path,
        job_id.as_str(),
        "cancelled",
        None,
        Some(ManagedErrorCode::Cancelled.as_str()),
    )?;

    if let Some(abort_handle) = active_sync_jobs().write().await.remove(job_id.as_str()) {
        abort_handle.abort();
    }

    info!(job_id = job_id.as_str(), stage = "cancel", "image job cancelled");
    Ok(())
}

#[tauri::command]
pub async fn submit_generate_image_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    input: ImageJobInput,
) -> Result<String, ManagedError> {
    let env = JobRuntimeEnv::from_app(&app)?;
    submit_generate_image_job_with_env(env, Some(app), state.inner(), input).await
}

#[tauri::command]
pub async fn get_generate_image_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    job_id: String,
) -> Result<PublicJob, ManagedError> {
    let env = JobRuntimeEnv::from_app(&app)?;
    get_generate_image_job_with_env(env, Some(app), state.inner(), job_id, false).await
}

#[tauri::command]
pub async fn retry_generate_image_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    job_id: String,
) -> Result<PublicJob, ManagedError> {
    let env = JobRuntimeEnv::from_app(&app)?;
    retry_generate_image_job_with_env(env, Some(app), state.inner(), job_id).await
}

#[tauri::command]
pub async fn cancel_generate_image_job(
    app: AppHandle,
    job_id: String,
) -> Result<(), ManagedError> {
    let env = JobRuntimeEnv::from_app(&app)?;
    cancel_generate_image_job_with_env(&env, job_id).await
}

// Legacy commands retained only so untouched `lib.rs` continues to compile until L6 deletes them.

#[derive(Debug, Serialize, Deserialize)]
pub struct GenerateRequestDto {
    pub prompt: String,
    pub model: String,
    #[serde(default)]
    pub provider_id: Option<String>,
    pub size: String,
    pub aspect_ratio: String,
    pub reference_images: Option<Vec<String>>,
    #[serde(default)]
    pub video_content: Option<Vec<VideoContentInput>>,
    pub extra_params: Option<HashMap<String, Value>>,
    #[serde(default)]
    pub provider_config: Option<HashMap<String, Value>>,
    #[serde(rename = "draftTaskId", default)]
    pub draft_task_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct DiscoverImageModelsRequest {
    pub provider_id: String,
    pub base_url: String,
    pub api_key: String,
    #[serde(default)]
    pub protocol: CustomImageProtocol,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum CustomImageProtocol {
    #[default]
    #[serde(rename = "openai-images")]
    OpenAiImages,
    #[serde(rename = "chaomo-images")]
    ChaomoImages,
    #[serde(rename = "fhl-images", alias = "fhl")]
    FhlImages,
    GeminiNative,
}

#[derive(Debug, Deserialize)]
pub struct DiscoverTextModelsRequest {
    pub base_url: String,
    pub api_key: String,
}

#[derive(Debug, Serialize)]
pub struct DiscoveredImageModelDto {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[tauri::command]
pub async fn set_api_key(_provider: String, _api_key: String) -> Result<(), String> {
    Err(ManagedErrorCode::ModelUnavailable.as_str().to_string())
}

#[tauri::command]
pub async fn discover_image_models(
    _request: DiscoverImageModelsRequest,
) -> Result<Vec<DiscoveredImageModelDto>, String> {
    Err(ManagedErrorCode::ModelUnavailable.as_str().to_string())
}

#[tauri::command]
pub async fn discover_text_models(
    _request: DiscoverTextModelsRequest,
) -> Result<Vec<DiscoveredImageModelDto>, String> {
    Err(ManagedErrorCode::ModelUnavailable.as_str().to_string())
}

#[tauri::command]
pub async fn cancel_video_generation_task(
    _api_key: String,
    _base_url: String,
    _task_id: String,
) -> Result<(), String> {
    Err(ManagedErrorCode::ModelUnavailable.as_str().to_string())
}

#[tauri::command]
pub async fn generate_image(_request: GenerateRequestDto) -> Result<String, String> {
    Err(ManagedErrorCode::ModelUnavailable.as_str().to_string())
}

#[tauri::command]
pub async fn list_models() -> Result<Vec<String>, String> {
    Ok(Vec::new())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::error::default_retryable_for_code;
    use crate::managed::Adapter;
    use serde_json::json;

    #[test]
    fn upgrades_existing_job_table_with_managed_and_recovery_columns() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE ai_generation_jobs (
              job_id TEXT PRIMARY KEY,
              provider_id TEXT NOT NULL,
              status TEXT NOT NULL,
              resumable INTEGER NOT NULL DEFAULT 0,
              external_task_id TEXT,
              external_task_meta_json TEXT,
              result TEXT,
              error TEXT,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            "#,
        )
        .unwrap();

        ensure_generation_jobs_table(&conn).unwrap();

        let mut stmt = conn.prepare("PRAGMA table_info(ai_generation_jobs)").unwrap();
        let column_names = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();

        for expected in [
            "poll_retry_count",
            "next_poll_at",
            "recovery_requires_manual_requery",
            "recovery_error",
            "public_model_id",
            "route_revision",
            "output_scope",
        ] {
            assert!(
                column_names.iter().any(|c| c == expected),
                "missing migrated column {expected}"
            );
        }
    }

    #[test]
    fn public_job_dto_never_exposes_upstream_task_id_or_secrets() {
        let dto = public_job_from_record(&GenerationJobRecord {
            job_id: "local-job-1".to_string(),
            public_model_id: Some("studio-image-1".to_string()),
            route_revision: Some("rev-1".to_string()),
            output_scope: Some(r#"{"type":"project","project_id":"p1"}"#.to_string()),
            status: "running".to_string(),
            resumable: true,
            external_task_id: Some("upstream-task-SENTINEL-999".to_string()),
            external_task_meta_json: Some(r#"{"status_path":"/v1/images/t"}"#.to_string()),
            result: None,
            error: None,
            poll_retry_count: 1,
            next_poll_at: Some(2_000),
            recovery_requires_manual_requery: false,
            recovery_error: Some("control_plane_unavailable".to_string()),
        });

        let serialized = serde_json::to_string(&dto).unwrap();
        assert!(!serialized.contains("upstream-task-SENTINEL-999"));
        assert!(!serialized.contains("status_path"));
        assert_eq!(dto.status, "running");
        let recovery = dto.recovery.unwrap();
        assert_eq!(recovery.retry_count, 1);
        assert_eq!(
            recovery.last_error,
            Some(ManagedError::retryable(
                ManagedErrorCode::ControlPlaneUnavailable
            ))
        );
    }

    #[test]
    fn output_scope_serde_tag_round_trips() {
        let project = OutputScope::Project {
            project_id: "proj-1".to_string(),
        };
        let batch = OutputScope::BatchCrop {
            batch_id: "batch-9".to_string(),
        };
        assert_eq!(
            serde_json::to_value(&project).unwrap(),
            json!({ "type": "project", "project_id": "proj-1" })
        );
        assert_eq!(
            serde_json::to_value(&batch).unwrap(),
            json!({ "type": "batch_crop", "batch_id": "batch-9" })
        );
        assert_eq!(
            serde_json::from_value::<OutputScope>(json!({ "type": "project", "project_id": "proj-1" })).unwrap(),
            project
        );
        assert_eq!(
            serde_json::from_value::<OutputScope>(json!({ "type": "batch_crop", "batch_id": "batch-9" })).unwrap(),
            batch
        );
    }

    #[test]
    fn default_retryable_flag_matches_closed_error_semantics() {
        assert!(default_retryable_for_code(
            ManagedErrorCode::ControlPlaneUnavailable
        ));
        assert!(default_retryable_for_code(ManagedErrorCode::RateLimited));
        assert!(default_retryable_for_code(ManagedErrorCode::UpstreamTimeout));
        assert!(default_retryable_for_code(ManagedErrorCode::DownloadFailed));
        assert!(!default_retryable_for_code(ManagedErrorCode::RouteChanged));
        assert!(!default_retryable_for_code(
            ManagedErrorCode::ContentFiltered
        ));
    }

    fn temp_runtime_env() -> (PathBuf, JobRuntimeEnv) {
        let root = std::env::temp_dir().join(format!("lumina-l2-test-{}", Uuid::new_v4()));
        let app_data_dir = root.join("app_data");
        let temp_dir = root.join("temp");
        std::fs::create_dir_all(&app_data_dir).unwrap();
        std::fs::create_dir_all(&temp_dir).unwrap();
        let env = JobRuntimeEnv {
            db_path: app_data_dir.join("projects.db"),
            app_data_dir,
            temp_dir,
            sync_timeout: Duration::from_secs(10),
            async_timeout: Duration::from_secs(10),
        };
        (root, env)
    }

    fn tokens_json() -> String {
        json!({
            "access_token": "access-ok",
            "access_expires_at": "2099-01-01T00:00:00Z",
            "refresh_token": "refresh-ok",
            "refresh_expires_at": "2099-01-01T00:00:00Z",
            "account": {
                "user_id": "u-1",
                "username": "alice",
                "display_name": "Alice",
                "enterprise_name": "Acme",
                "must_change_password": false
            }
        })
        .to_string()
    }

    #[tokio::test]
    async fn route_changed_terminates_poll_without_resubmitting_and_unreachable_cp_stays_retryable() {
        let (root, env) = temp_runtime_env();

        // 1. Control plane serves rev-2 while DB job holds rev-1 -> route_changed, submit endpoint never called
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;

        let _login = cp_server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json())
            .create_async()
            .await;

        let config_path = format!(
            "/api/v1/client/runtime-config?adapters={}",
            Adapter::query_value()
        );
        let _cfg = cp_server
            .mock("GET", config_path.as_str())
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "config_version": 2,
                    "ttl_seconds": 900,
                    "models": [{
                        "public_model_id": "studio-image-1",
                        "display_name": "Studio",
                        "capability": "image",
                        "sort_order": 1,
                        "route": {
                            "revision": "rev-2",
                            "adapter_type": "openai_image_async",
                            "base_url": format!("{}/v1", upstream.url()),
                            "auth_type": "bearer",
                            "api_key": "test-key-SENTINEL-rc",
                            "upstream_model_id": "upstream-model-a",
                            "extra_headers": {},
                            "request_profile": {}
                        }
                    }]
                })
                .to_string(),
            )
            .create_async()
            .await;

        let submit_never_called = upstream
            .mock("POST", "/v1/images/generations")
            .expect(0)
            .create_async()
            .await;

        let state = ManagedState::with_base_url(cp_server.url());
        state.login("alice", "pass").await.unwrap();

        insert_generation_job(
            &env.db_path,
            "job-rev-mismatch",
            "studio-image-1",
            "rev-1",
            r#"{"type":"project","project_id":"proj-1"}"#,
            "running",
            true,
            Some("task-old-1"),
            None,
            None,
            None,
        )
        .unwrap();

        let job = get_generate_image_job_with_env(
            env.clone(),
            None,
            &state,
            "job-rev-mismatch".to_string(),
            false,
        )
        .await
        .unwrap();
        assert_eq!(job.status, "failed");
        assert_eq!(
            job.error,
            Some(ManagedError::non_retryable(ManagedErrorCode::RouteChanged))
        );
        submit_never_called.assert_async().await;

        // 2. Control plane returns 503 on cold start (no snapshot yet) -> control_plane_unavailable retryable, job still running
        let mut down_cp = mockito::Server::new_async().await;
        let _down_login = down_cp
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json())
            .create_async()
            .await;
        let _down_cfg = down_cp
            .mock("GET", config_path.as_str())
            .with_status(503)
            .create_async()
            .await;

        let cold_state = ManagedState::with_base_url(down_cp.url());
        cold_state.login("alice", "pass").await.unwrap();

        insert_generation_job(
            &env.db_path,
            "job-cp-down",
            "studio-image-1",
            "rev-1",
            r#"{"type":"project","project_id":"proj-1"}"#,
            "running",
            true,
            Some("task-cold-1"),
            None,
            None,
            None,
        )
        .unwrap();

        let pending = get_generate_image_job_with_env(
            env.clone(),
            None,
            &cold_state,
            "job-cp-down".to_string(),
            false,
        )
        .await
        .unwrap();
        assert_eq!(pending.status, "running");
        assert_eq!(pending.error, None);
        let recovery = pending.recovery.expect("expected retryable recovery state");
        assert_eq!(recovery.retry_count, 1);
        assert_eq!(
            recovery.last_error,
            Some(ManagedError::retryable(
                ManagedErrorCode::ControlPlaneUnavailable
            ))
        );

        let stored = get_generation_job(&env.db_path, "job-cp-down")
            .unwrap()
            .unwrap();
        assert_eq!(stored.status, "running");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[derive(Clone, Default)]
    struct LogCaptureWriter {
        buf: Arc<std::sync::Mutex<Vec<u8>>>,
    }

    impl std::io::Write for LogCaptureWriter {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            self.buf.lock().unwrap().extend_from_slice(data);
            Ok(data.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for LogCaptureWriter {
        type Writer = Self;

        fn make_writer(&'a self) -> Self::Writer {
            self.clone()
        }
    }

    fn test_png_with_metadata(sentinel: &str) -> (Vec<u8>, image::RgbaImage) {
        let pixels = image::RgbaImage::from_fn(4, 4, |x, y| {
            image::Rgba([(x * 50) as u8, (y * 60) as u8, 200, 255])
        });
        let mut buf = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(pixels.clone())
            .write_to(&mut buf, image::ImageFormat::Png)
            .unwrap();
        let clean = buf.into_inner();
        let iend_pos = clean.len() - 12;

        let make_chunk = |ctype: &[u8; 4], data: &[u8]| -> Vec<u8> {
            let mut crc: u32 = 0xFFFF_FFFF;
            for &b in ctype.iter().chain(data.iter()) {
                crc ^= u32::from(b);
                for _ in 0..8 {
                    crc = if (crc & 1) != 0 {
                        (crc >> 1) ^ 0xEDB8_8320
                    } else {
                        crc >> 1
                    };
                }
            }
            crc ^= 0xFFFF_FFFF;
            let mut c = Vec::with_capacity(12 + data.len());
            c.extend_from_slice(&(data.len() as u32).to_be_bytes());
            c.extend_from_slice(ctype);
            c.extend_from_slice(data);
            c.extend_from_slice(&crc.to_be_bytes());
            c
        };

        let mut dirty = Vec::new();
        dirty.extend_from_slice(&clean[..iend_pos]);
        let text_data = format!("Software\0{sentinel}");
        dirty.extend_from_slice(&make_chunk(b"tEXt", text_data.as_bytes()));
        let itxt_data = format!("Description\0\0\0\0\0{sentinel}");
        dirty.extend_from_slice(&make_chunk(b"iTXt", itxt_data.as_bytes()));
        let exif_data = format!("Exif\0\0{sentinel}");
        dirty.extend_from_slice(&make_chunk(b"eXIf", exif_data.as_bytes()));
        dirty.extend_from_slice(&clean[iend_pos..]);
        (dirty, pixels)
    }

    fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
        !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
    }

    async fn setup_managed_state_with_models(
        cp_server: &mut mockito::ServerGuard,
        models: Value,
    ) -> ManagedState {
        let _login = cp_server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json())
            .create_async()
            .await;

        let config_path = format!(
            "/api/v1/client/runtime-config?adapters={}",
            Adapter::query_value()
        );
        let _cfg = cp_server
            .mock("GET", config_path.as_str())
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "config_version": 1,
                    "ttl_seconds": 900,
                    "models": models
                })
                .to_string(),
            )
            .create_async()
            .await;

        let state = ManagedState::with_base_url(cp_server.url());
        state.login("alice", "pass").await.unwrap();
        state
    }

    #[tokio::test]
    async fn sync_and_async_jobs_persist_clean_files_and_never_leak_sentinels_to_public_job_sqlite_or_logs()
    {
        use tracing::instrument::WithSubscriber;

        let capture = LogCaptureWriter::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(capture.clone())
            .with_max_level(tracing::Level::TRACE)
            .with_ansi(false)
            .finish();

        let sentinel_key = "test-key-SENTINEL-e2e-77a1";
        let sentinel_upstream_model = "upstream-model-SENTINEL-e2e";
        let sentinel_task_prefix = "task-SENTINEL-99a8";
        let sentinel_task_id = format!("{sentinel_task_prefix}-beef");

        let (root, env) = temp_runtime_env();

        async {
            let mut cp_server = mockito::Server::new_async().await;
            let mut upstream = mockito::Server::new_async().await;
            let (dirty_png, expected_pixels) =
                test_png_with_metadata("upstream.invalid-SENTINEL-meta");

            let _sync_gen = upstream
                .mock("POST", "/v1/images/generations")
                .match_body(mockito::Matcher::PartialJson(json!({
                    "model": sentinel_upstream_model,
                    "prompt": "sync apple"
                })))
                .with_status(200)
                .with_header("content-type", "application/json")
                .with_body(
                    json!({
                        "data": [{ "url": format!("{}/assets/sync.png", upstream.url()) }]
                    })
                    .to_string(),
                )
                .expect(1)
                .create_async()
                .await;

            let _sync_asset = upstream
                .mock("GET", "/assets/sync.png")
                .with_status(200)
                .with_header("content-type", "image/png")
                .with_body(dirty_png.clone())
                .expect(1)
                .create_async()
                .await;

            let _async_gen = upstream
                .mock("POST", "/v1/images/generations")
                .match_body(mockito::Matcher::PartialJson(json!({
                    "model": sentinel_upstream_model,
                    "prompt": "async apple",
                    "async": true
                })))
                .with_status(202)
                .with_header("content-type", "application/json")
                .with_body(
                    json!({
                        "id": sentinel_task_id,
                        "task_id": sentinel_task_id,
                        "status": "running"
                    })
                    .to_string(),
                )
                .expect(1)
                .create_async()
                .await;

            let _async_poll_done = upstream
                .mock("GET", format!("/v1/images/{sentinel_task_id}").as_str())
                .with_status(200)
                .with_header("content-type", "application/json")
                .with_body(
                    json!({
                        "id": sentinel_task_id,
                        "status": "completed",
                        "data": [{ "url": format!("{}/assets/async.png", upstream.url()) }]
                    })
                    .to_string(),
                )
                .expect(1)
                .create_async()
                .await;

            let _async_asset = upstream
                .mock("GET", "/assets/async.png")
                .with_status(200)
                .with_header("content-type", "image/png")
                .with_body(dirty_png.clone())
                .expect(1)
                .create_async()
                .await;

            let state = setup_managed_state_with_models(
                &mut cp_server,
                json!([
                    {
                        "public_model_id": "studio-sync",
                        "display_name": "Studio Sync",
                        "capability": "image",
                        "sort_order": 1,
                        "route": {
                            "revision": "rev-s1",
                            "adapter_type": "openai_image",
                            "base_url": format!("{}/v1", upstream.url()),
                            "auth_type": "bearer",
                            "api_key": sentinel_key,
                            "upstream_model_id": sentinel_upstream_model,
                            "extra_headers": {},
                            "request_profile": {}
                        }
                    },
                    {
                        "public_model_id": "studio-async",
                        "display_name": "Studio Async",
                        "capability": "image",
                        "sort_order": 2,
                        "route": {
                            "revision": "rev-a1",
                            "adapter_type": "openai_image_async",
                            "base_url": format!("{}/v1", upstream.url()),
                            "auth_type": "bearer",
                            "api_key": sentinel_key,
                            "upstream_model_id": sentinel_upstream_model,
                            "extra_headers": {},
                            "request_profile": {}
                        }
                    }
                ]),
            )
            .await;

            // Sync path
            let sync_job_id = submit_generate_image_job_with_env(
                env.clone(),
                None,
                &state,
                ImageJobInput {
                    public_model_id: "studio-sync".to_string(),
                    prompt: "sync apple".to_string(),
                    aspect_ratio: "1:1".to_string(),
                    resolution: "1K".to_string(),
                    reference_images: vec![],
                    output_scope: OutputScope::Project {
                        project_id: "proj-e2e".to_string(),
                    },
                    extra_params: None,
                },
            )
            .await
            .unwrap();

            let sync_job = loop {
                let job = get_generate_image_job_with_env(
                    env.clone(),
                    None,
                    &state,
                    sync_job_id.clone(),
                    false,
                )
                .await
                .unwrap();
                if job.status != "running" {
                    break job;
                }
                tokio::task::yield_now().await;
            };
            assert_eq!(sync_job.status, "succeeded");
            let sync_path = PathBuf::from(sync_job.local_path.as_ref().unwrap());
            assert!(sync_path.is_file());
            let sync_name = sync_path.file_name().unwrap().to_str().unwrap();
            assert!(sync_name.starts_with("luminae_studio-sync_"));
            assert!(!sync_name.contains(sentinel_upstream_model));

            // Async path
            let async_job_id = submit_generate_image_job_with_env(
                env.clone(),
                None,
                &state,
                ImageJobInput {
                    public_model_id: "studio-async".to_string(),
                    prompt: "async apple".to_string(),
                    aspect_ratio: "1:1".to_string(),
                    resolution: "1K".to_string(),
                    reference_images: vec![],
                    output_scope: OutputScope::Project {
                        project_id: "proj-e2e".to_string(),
                    },
                    extra_params: None,
                },
            )
            .await
            .unwrap();

            let async_job = get_generate_image_job_with_env(
                env.clone(),
                None,
                &state,
                async_job_id,
                false,
            )
            .await
            .unwrap();
            assert_eq!(async_job.status, "succeeded");
            let async_path = PathBuf::from(async_job.local_path.as_ref().unwrap());
            assert!(async_path.is_file());
            let async_bytes = std::fs::read(&async_path).unwrap();
            assert!(!async_bytes.windows(4).any(|w| w == b"tEXt" || w == b"iTXt" || w == b"eXIf"));
            assert_eq!(
                image::load_from_memory(&async_bytes).unwrap().to_rgba8(),
                expected_pixels
            );

            // Check PublicJob JSON has zero leaks
            for job in [&sync_job, &async_job] {
                let job_json = serde_json::to_string(job).unwrap();
                for forbidden in [
                    sentinel_key,
                    "upstream.invalid",
                    sentinel_task_prefix,
                    sentinel_upstream_model,
                ] {
                    assert!(
                        !job_json.contains(forbidden),
                        "PublicJob leaked {forbidden}: {job_json}"
                    );
                }
            }
        }
        .with_subscriber(subscriber)
        .await;

        // Byte-scan SQLite DB + WAL + captured tracing logs
        let db_bytes = std::fs::read(&env.db_path).unwrap_or_default();
        let wal_path = PathBuf::from(format!("{}-wal", env.db_path.display()));
        let wal_bytes = std::fs::read(&wal_path).unwrap_or_default();
        let log_bytes = capture.buf.lock().unwrap().clone();

        for (label, haystack) in [
            ("sqlite db", db_bytes.as_slice()),
            ("sqlite wal", wal_bytes.as_slice()),
            ("tracing logs", log_bytes.as_slice()),
        ] {
            for forbidden in [
                sentinel_key,
                "upstream.invalid",
                sentinel_task_prefix,
                sentinel_upstream_model,
            ] {
                assert!(
                    !contains_bytes(haystack, forbidden.as_bytes()),
                    "{label} unexpectedly contained forbidden marker {forbidden}"
                );
            }
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn download_500_fails_job_with_download_failed_and_db_not_succeeded() {
        let (root, env) = temp_runtime_env();
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;

        let _submit = upstream
            .mock("POST", "/v1/images/generations")
            .with_status(202)
            .with_header("content-type", "application/json")
            .with_body(r#"{"task_id":"task-dl500","status":"running"}"#)
            .create_async()
            .await;

        let _poll = upstream
            .mock("GET", "/v1/images/task-dl500")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "task_id": "task-dl500",
                    "status": "completed",
                    "data": [{ "url": format!("{}/assets/broken.png", upstream.url()) }]
                })
                .to_string(),
            )
            .create_async()
            .await;

        let _download_500 = upstream
            .mock("GET", "/assets/broken.png")
            .with_status(500)
            .with_body("internal error on upstream.invalid")
            .expect(1)
            .create_async()
            .await;

        let state = setup_managed_state_with_models(
            &mut cp_server,
            json!([{
                "public_model_id": "studio-async",
                "display_name": "Studio Async",
                "capability": "image",
                "sort_order": 1,
                "route": {
                    "revision": "rev-1",
                    "adapter_type": "openai_image_async",
                    "base_url": format!("{}/v1", upstream.url()),
                    "auth_type": "bearer",
                    "api_key": "test-key-SENTINEL-dl500",
                    "upstream_model_id": "upstream-model-a",
                    "extra_headers": {},
                    "request_profile": {}
                }
            }]),
        )
        .await;

        let job_id = submit_generate_image_job_with_env(
            env.clone(),
            None,
            &state,
            ImageJobInput {
                public_model_id: "studio-async".to_string(),
                prompt: "apple".to_string(),
                aspect_ratio: "1:1".to_string(),
                resolution: "1K".to_string(),
                reference_images: vec![],
                output_scope: OutputScope::Project {
                    project_id: "proj-dl".to_string(),
                },
                extra_params: None,
            },
        )
        .await
        .unwrap();

        let job = get_generate_image_job_with_env(env.clone(), None, &state, job_id.clone(), false)
            .await
            .unwrap();
        assert_eq!(job.status, "failed");
        assert_eq!(job.local_path, None);
        assert_eq!(
            job.error,
            Some(ManagedError::retryable(ManagedErrorCode::DownloadFailed))
        );

        let record = get_generation_job(&env.db_path, &job_id).unwrap().unwrap();
        assert_ne!(record.status, "succeeded");
        assert_eq!(record.status, "failed");
        assert_eq!(record.error.as_deref(), Some("download_failed"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn batch_crop_output_lands_in_batch_cache_dir_and_survives_project_images_prune() {
        let (root, env) = temp_runtime_env();
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;
        let (png_bytes, _) = test_png_with_metadata("clean");

        let _submit = upstream
            .mock("POST", "/v1/images/generations")
            .with_status(202)
            .with_header("content-type", "application/json")
            .with_body(r#"{"task_id":"task-bc1","status":"running"}"#)
            .create_async()
            .await;
        let _poll = upstream
            .mock("GET", "/v1/images/task-bc1")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "task_id": "task-bc1",
                    "status": "completed",
                    "data": [{ "url": format!("{}/assets/bc.png", upstream.url()) }]
                })
                .to_string(),
            )
            .create_async()
            .await;
        let _asset = upstream
            .mock("GET", "/assets/bc.png")
            .with_status(200)
            .with_body(png_bytes)
            .create_async()
            .await;

        let state = setup_managed_state_with_models(
            &mut cp_server,
            json!([{
                "public_model_id": "studio-batch",
                "display_name": "Studio Batch",
                "capability": "image",
                "sort_order": 1,
                "route": {
                    "revision": "rev-b1",
                    "adapter_type": "openai_image_async",
                    "base_url": format!("{}/v1", upstream.url()),
                    "auth_type": "bearer",
                    "api_key": "test-key-SENTINEL-bc",
                    "upstream_model_id": "upstream-model-a",
                    "extra_headers": {},
                    "request_profile": {}
                }
            }]),
        )
        .await;

        let job_id = submit_generate_image_job_with_env(
            env.clone(),
            None,
            &state,
            ImageJobInput {
                public_model_id: "studio-batch".to_string(),
                prompt: "fill background".to_string(),
                aspect_ratio: "1:1".to_string(),
                resolution: "1K".to_string(),
                reference_images: vec![],
                output_scope: OutputScope::BatchCrop {
                    batch_id: "batch-session-42".to_string(),
                },
                extra_params: None,
            },
        )
        .await
        .unwrap();

        let job = get_generate_image_job_with_env(env.clone(), None, &state, job_id, false)
            .await
            .unwrap();
        assert_eq!(job.status, "succeeded");
        let output_path = PathBuf::from(job.local_path.unwrap());
        let expected_batch_dir = env
            .temp_dir
            .join("lumina-batch-image-crop")
            .join("batch-session-42");
        assert!(output_path.starts_with(&expected_batch_dir));
        assert!(output_path.is_file());

        // Simulate project save + prune_unreferenced_images sweep on app_data_dir/images
        let images_dir = env.app_data_dir.join("images");
        std::fs::create_dir_all(&images_dir).unwrap();
        let unreferenced_decoy = images_dir.join("orphan.png");
        std::fs::write(&unreferenced_decoy, b"orphan").unwrap();

        let conn = open_db_at(&env.db_path).unwrap();
        crate::commands::project_state::ensure_projects_table(&conn).unwrap();
        let mut stmt = conn
            .prepare("SELECT DISTINCT path FROM project_image_refs")
            .unwrap();
        let referenced: HashSet<String> = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        for entry in std::fs::read_dir(&images_dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_file() && !referenced.contains(&path.to_string_lossy().to_string()) {
                std::fs::remove_file(&path).unwrap();
            }
        }

        assert!(!unreferenced_decoy.exists());
        assert!(output_path.is_file());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn crash_recovery_with_fresh_managed_state_writes_result_to_persisted_output_scope() {
        let (root, env) = temp_runtime_env();
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;
        let (png_bytes, _) = test_png_with_metadata("crash-resume");

        let _poll_proj = upstream
            .mock("GET", "/v1/images/task-resume-proj")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "task_id": "task-resume-proj",
                    "status": "completed",
                    "data": [{ "url": format!("{}/assets/resumed-proj.png", upstream.url()) }]
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let _poll_batch = upstream
            .mock("GET", "/v1/images/task-resume-batch")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "task_id": "task-resume-batch",
                    "status": "completed",
                    "data": [{ "url": format!("{}/assets/resumed-batch.png", upstream.url()) }]
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let _a1 = upstream
            .mock("GET", "/assets/resumed-proj.png")
            .with_status(200)
            .with_body(png_bytes.clone())
            .create_async()
            .await;
        let _a2 = upstream
            .mock("GET", "/assets/resumed-batch.png")
            .with_status(200)
            .with_body(png_bytes)
            .create_async()
            .await;

        // Pre-seed in-progress DB rows as if app was killed mid-generation
        insert_generation_job(
            &env.db_path,
            "job-killed-proj",
            "studio-async",
            "rev-k1",
            r#"{"type":"project","project_id":"proj-killed-9"}"#,
            "running",
            true,
            Some("task-resume-proj"),
            None,
            None,
            None,
        )
        .unwrap();
        insert_generation_job(
            &env.db_path,
            "job-killed-batch",
            "studio-async",
            "rev-k1",
            r#"{"type":"batch_crop","batch_id":"batch-killed-7"}"#,
            "running",
            true,
            Some("task-resume-batch"),
            None,
            None,
            None,
        )
        .unwrap();

        // Brand-new ManagedState simulates cold restart
        let fresh_state = setup_managed_state_with_models(
            &mut cp_server,
            json!([{
                "public_model_id": "studio-async",
                "display_name": "Studio Async",
                "capability": "image",
                "sort_order": 1,
                "route": {
                    "revision": "rev-k1",
                    "adapter_type": "openai_image_async",
                    "base_url": format!("{}/v1", upstream.url()),
                    "auth_type": "bearer",
                    "api_key": "test-key-SENTINEL-resume",
                    "upstream_model_id": "upstream-model-a",
                    "extra_headers": {},
                    "request_profile": {}
                }
            }]),
        )
        .await;

        let proj_job = get_generate_image_job_with_env(
            env.clone(),
            None,
            &fresh_state,
            "job-killed-proj".to_string(),
            false,
        )
        .await
        .unwrap();
        assert_eq!(proj_job.status, "succeeded");
        let proj_path = PathBuf::from(proj_job.local_path.unwrap());
        assert!(proj_path.starts_with(
            env.app_data_dir
                .join("projects")
                .join("proj-killed-9")
                .join("outputs/images")
        ));
        assert!(proj_path.is_file());

        let batch_job = get_generate_image_job_with_env(
            env.clone(),
            None,
            &fresh_state,
            "job-killed-batch".to_string(),
            false,
        )
        .await
        .unwrap();
        assert_eq!(batch_job.status, "succeeded");
        let batch_path = PathBuf::from(batch_job.local_path.unwrap());
        assert!(batch_path.starts_with(
            env.temp_dir
                .join("lumina-batch-image-crop")
                .join("batch-killed-7")
        ));
        assert!(batch_path.is_file());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn error_mapping_matrix_and_log_db_return_redaction() {
        use tokio::net::TcpListener;
        use tracing::instrument::WithSubscriber;

        let capture = LogCaptureWriter::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(capture.clone())
            .with_max_level(tracing::Level::TRACE)
            .with_ansi(false)
            .finish();

        let (root, mut env) = temp_runtime_env();
        let sentinel_key = "test-key-SENTINEL-err-55";

        async {
            for (http_status, body, expected) in [
                (
                    401,
                    r#"{"error":{"code":"invalid_api_key","message":"auth failed at https://upstream.invalid/v1"}}"#,
                    ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable),
                ),
                (
                    402,
                    r#"{"error":{"code":"insufficient_quota","message":"quota on upstream.invalid"}}"#,
                    ManagedError::non_retryable(ManagedErrorCode::QuotaExceeded),
                ),
                (
                    429,
                    r#"{"error":{"code":"rate_limit_exceeded","message":"slow down upstream.invalid"}}"#,
                    ManagedError::retryable(ManagedErrorCode::RateLimited),
                ),
                (
                    400,
                    r#"{"error":{"type":"invalid_request_error","message":"bad param at upstream.invalid"}}"#,
                    ManagedError::non_retryable(ManagedErrorCode::InvalidInput),
                ),
                (
                    400,
                    r#"{"error":{"code":"content_policy_violation","message":"blocked at upstream.invalid"}}"#,
                    ManagedError::non_retryable(ManagedErrorCode::ContentFiltered),
                ),
                (
                    502,
                    r#"{"error":{"type":"image_service_error","message":"gateway upstream.invalid down"}}"#,
                    ManagedError::retryable(ManagedErrorCode::UpstreamError),
                ),
            ] {
                let mut cp_server = mockito::Server::new_async().await;
                let mut upstream = mockito::Server::new_async().await;
                let _mock = upstream
                    .mock("POST", "/v1/images/generations")
                    .with_status(http_status)
                    .with_header("content-type", "application/json")
                    .with_body(body)
                    .create_async()
                    .await;

                let state = setup_managed_state_with_models(
                    &mut cp_server,
                    json!([{
                        "public_model_id": "studio-err",
                        "display_name": "Studio Err",
                        "capability": "image",
                        "sort_order": 1,
                        "route": {
                            "revision": "rev-e1",
                            "adapter_type": "openai_image_async",
                            "base_url": format!("{}/v1", upstream.url()),
                            "auth_type": "bearer",
                            "api_key": sentinel_key,
                            "upstream_model_id": "upstream-model-err",
                            "extra_headers": {},
                            "request_profile": {}
                        }
                    }]),
                )
                .await;

                let err = submit_generate_image_job_with_env(
                    env.clone(),
                    None,
                    &state,
                    ImageJobInput {
                        public_model_id: "studio-err".to_string(),
                        prompt: "test".to_string(),
                        aspect_ratio: "1:1".to_string(),
                        resolution: "1K".to_string(),
                        reference_images: vec![],
                        output_scope: OutputScope::Project {
                            project_id: "proj-err".to_string(),
                        },
                        extra_params: None,
                    },
                )
                .await
                .unwrap_err();
                assert_eq!(err, expected, "mismatch for status {http_status}");
                let serialized_err = serde_json::to_string(&err).unwrap();
                assert!(!serialized_err.contains("upstream.invalid"));
                assert!(!serialized_err.contains(sentinel_key));
            }

            // Timeout case (TCP accept without response)
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let stalled_addr = listener.local_addr().unwrap();
            let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
            let _stalled = tokio::spawn(async move {
                let (_sock, _) = listener.accept().await.unwrap();
                let _ = stop_rx.await;
            });

            let mut cp_timeout = mockito::Server::new_async().await;
            let state_timeout = setup_managed_state_with_models(
                &mut cp_timeout,
                json!([{
                    "public_model_id": "studio-timeout",
                    "display_name": "Studio Timeout",
                    "capability": "image",
                    "sort_order": 1,
                    "route": {
                        "revision": "rev-t1",
                        "adapter_type": "openai_image_async",
                        "base_url": format!("http://{stalled_addr}/v1"),
                        "auth_type": "bearer",
                        "api_key": sentinel_key,
                        "upstream_model_id": "upstream-model-timeout",
                        "extra_headers": {},
                        "request_profile": {}
                    }
                }]),
            )
            .await;

            env.async_timeout = Duration::from_millis(80);
            let timeout_err = submit_generate_image_job_with_env(
                env.clone(),
                None,
                &state_timeout,
                ImageJobInput {
                    public_model_id: "studio-timeout".to_string(),
                    prompt: "test".to_string(),
                    aspect_ratio: "1:1".to_string(),
                    resolution: "1K".to_string(),
                    reference_images: vec![],
                    output_scope: OutputScope::Project {
                        project_id: "proj-err".to_string(),
                    },
                    extra_params: None,
                },
            )
            .await
            .unwrap_err();
            let _ = stop_tx.send(());
            assert_eq!(
                timeout_err,
                ManagedError::retryable(ManagedErrorCode::UpstreamTimeout)
            );

            // Async task terminal failed case
            env.async_timeout = Duration::from_secs(10);
            let mut cp_fail = mockito::Server::new_async().await;
            let mut upstream_fail = mockito::Server::new_async().await;
            let _sub_fail = upstream_fail
                .mock("POST", "/v1/images/generations")
                .with_status(202)
                .with_body(r#"{"task_id":"task-SENTINEL-fail-1","status":"running"}"#)
                .create_async()
                .await;
            let _poll_fail = upstream_fail
                .mock("GET", "/v1/images/task-SENTINEL-fail-1")
                .with_status(200)
                .with_body(
                    r#"{"task_id":"task-SENTINEL-fail-1","status":"failed","http_status":502,"error":{"type":"image_task_error","message":"failed at upstream.invalid"}}"#,
                )
                .create_async()
                .await;

            let state_fail = setup_managed_state_with_models(
                &mut cp_fail,
                json!([{
                    "public_model_id": "studio-fail",
                    "display_name": "Studio Fail",
                    "capability": "image",
                    "sort_order": 1,
                    "route": {
                        "revision": "rev-f1",
                        "adapter_type": "openai_image_async",
                        "base_url": format!("{}/v1", upstream_fail.url()),
                        "auth_type": "bearer",
                        "api_key": sentinel_key,
                        "upstream_model_id": "upstream-model-fail",
                        "extra_headers": {},
                        "request_profile": {}
                    }
                }]),
            )
            .await;

            let failed_job_id = submit_generate_image_job_with_env(
                env.clone(),
                None,
                &state_fail,
                ImageJobInput {
                    public_model_id: "studio-fail".to_string(),
                    prompt: "test".to_string(),
                    aspect_ratio: "1:1".to_string(),
                    resolution: "1K".to_string(),
                    reference_images: vec![],
                    output_scope: OutputScope::Project {
                        project_id: "proj-err".to_string(),
                    },
                    extra_params: None,
                },
            )
            .await
            .unwrap();
            let failed_job =
                get_generate_image_job_with_env(env.clone(), None, &state_fail, failed_job_id, false)
                    .await
                    .unwrap();
            assert_eq!(failed_job.status, "failed");
            assert_eq!(
                failed_job.error,
                Some(ManagedError::non_retryable(ManagedErrorCode::UpstreamError))
            );
            let failed_json = serde_json::to_string(&failed_job).unwrap();
            assert!(!failed_json.contains("upstream.invalid"));
            assert!(!failed_json.contains("task-SENTINEL-fail-1"));
        }
        .with_subscriber(subscriber)
        .await;

        let log_bytes = capture.buf.lock().unwrap().clone();
        let db_bytes = std::fs::read(&env.db_path).unwrap_or_default();
        let wal_bytes =
            std::fs::read(format!("{}-wal", env.db_path.display())).unwrap_or_default();
        for (label, haystack) in [
            ("logs", log_bytes.as_slice()),
            ("sqlite db", db_bytes.as_slice()),
            ("sqlite wal", wal_bytes.as_slice()),
        ] {
            for forbidden in [sentinel_key, "upstream.invalid", "task-SENTINEL-fail"] {
                assert!(
                    !contains_bytes(haystack, forbidden.as_bytes()),
                    "{label} leaked {forbidden}"
                );
            }
        }

        let _ = std::fs::remove_dir_all(&root);
    }
}
