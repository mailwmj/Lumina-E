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

use crate::ai::error::{default_retryable_for_code, managed_error_from_stored_code};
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

    // Segment 1 minimal persistence hook; Segment 2 replaces this with
    // `commands::image::download_and_persist_generated_image` (custom redirect policy,
    // magic-byte validation, PNG/JPEG/WebP metadata stripping, atomic write).
    let bytes = if let Some((_, payload)) = image_source.split_once(',') {
        use base64::{engine::general_purpose::STANDARD, Engine};
        STANDARD
            .decode(payload.trim())
            .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?
    } else if image_source.starts_with("http://") || image_source.starts_with("https://") || image_source.starts_with('/') {
        let client = build_upstream_client(env.async_timeout)?;
        let url = if image_source.starts_with('/') {
            crate::ai::resolve_route_path(&route.base_url, image_source)?
        } else {
            url::Url::parse(image_source)
                .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?
        };
        let mut req = client.get(url.clone());
        if url.origin() == route.base_url.origin() {
            let headers = crate::ai::build_route_headers(route)?;
            req = req.headers(headers);
        }
        let resp = req.send().await.map_err(|_| {
            warn!(
                job_id = job_id,
                stage = "download",
                code = ManagedErrorCode::DownloadFailed.as_str(),
                "image result download failed"
            );
            ManagedError::retryable(ManagedErrorCode::DownloadFailed)
        })?;
        if !resp.status().is_success() {
            warn!(
                job_id = job_id,
                stage = "download",
                http_status = resp.status().as_u16(),
                code = ManagedErrorCode::DownloadFailed.as_str(),
                "image result download non-2xx"
            );
            return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
        }
        resp.bytes()
            .await
            .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?
            .to_vec()
    } else {
        return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
    };

    let rand_id = Uuid::new_v4().simple().to_string();
    let safe_model: String = public_model_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') { c } else { '_' })
        .collect();
    let file_path = output_dir.join(format!("luminae_{}_{}.png", safe_model, &rand_id[..8]));
    std::fs::write(&file_path, bytes)
        .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))?;
    Ok(file_path.to_string_lossy().to_string())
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

            let handle = tokio::spawn(async move {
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
            });

            active_sync_jobs()
                .write()
                .await
                .insert(job_id.clone(), handle.abort_handle());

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
}
