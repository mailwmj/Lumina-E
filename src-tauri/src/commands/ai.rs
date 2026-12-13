use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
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
    assert_origin_free_path, ManagedImageRequest, ManagedTaskHandle, ManagedTaskPollResult,
    ManagedTaskSubmission,
};
use crate::managed::{Adapter, ManagedError, ManagedErrorCode, ManagedState};

const MANAGED_PROVIDER_ID: &str = "managed";

struct ActiveSyncJob {
    abort_handle: AbortHandle,
    submitted_epoch: u64,
}

static ACTIVE_SYNC_JOBS: std::sync::OnceLock<Arc<RwLock<HashMap<String, ActiveSyncJob>>>> =
    std::sync::OnceLock::new();

fn active_sync_jobs() -> &'static Arc<RwLock<HashMap<String, ActiveSyncJob>>> {
    ACTIVE_SYNC_JOBS.get_or_init(|| Arc::new(RwLock::new(HashMap::new())))
}

pub(crate) fn job_poll_lock(job_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    static JOB_POLL_LOCKS: std::sync::OnceLock<
        Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
    > = std::sync::OnceLock::new();
    let map = JOB_POLL_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().expect("job poll locks mutex poisoned");
    guard.retain(|_, weak| weak.strong_count() > 0);
    if let Some(existing) = guard.get(job_id).and_then(Weak::upgrade) {
        return existing;
    }
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    guard.insert(job_id.to_string(), Arc::downgrade(&lock));
    lock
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
    pub transparent_background: bool,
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
    owner_user_id: Option<String>,
    key_id: Option<i64>,
    usage_action: Option<String>,
    usage_resolution: Option<String>,
    output_scope: Option<String>,
    status: String,
    resumable: bool,
    external_task_id: Option<String>,
    external_task_meta_json: Option<String>,
    result: Option<String>,
    error: Option<String>,
    error_retryable: Option<bool>,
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
    pub(crate) fn from_app(app: &AppHandle) -> Result<Self, ManagedError> {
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

pub(crate) fn validate_project_id(project_id: &str) -> Result<(), ManagedError> {
    if project_id.is_empty()
        || project_id.len() > 128
        || !project_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-' || character == '_')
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

pub(crate) fn now_ms() -> i64 {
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
          job_kind TEXT NOT NULL DEFAULT 'image',
          owner_user_id TEXT,
          status TEXT NOT NULL,
          resumable INTEGER NOT NULL DEFAULT 0,
          external_task_id TEXT,
          external_task_meta_json TEXT,
          result TEXT,
          error TEXT,
          error_retryable INTEGER,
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
        ("job_kind", "TEXT NOT NULL DEFAULT 'image'"),
        ("owner_user_id", "TEXT"),
        ("key_id", "INTEGER"),
        ("usage_action", "TEXT"),
        ("usage_resolution", "TEXT"),
        ("output_scope", "TEXT"),
        ("error_retryable", "INTEGER"),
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

pub(crate) fn open_db_at(db_path: &Path) -> Result<Connection, ManagedError> {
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

fn validate_persisted_task_meta_json(meta_json: &str) -> Result<(), ManagedError> {
    let parsed: PersistedTaskMeta = serde_json::from_str(meta_json)
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
    if let Some(status_path) = parsed.status_path.as_deref() {
        assert_origin_free_path(status_path)?;
    }
    if let Some(result_path) = parsed.result_path.as_deref() {
        assert_origin_free_path(result_path)?;
    }
    Ok(())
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
    error: Option<&ManagedError>,
) -> Result<(), ManagedError> {
    if let Some(meta_json) = external_task_meta_json {
        validate_persisted_task_meta_json(meta_json)?;
    }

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
          error_retryable,
          created_at,
          updated_at
        )
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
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
            error.map(|e| e.code.as_str()),
            error.map(|e| if e.retryable { 1_i64 } else { 0_i64 }),
            now,
            now
        ],
    )
    .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
    Ok(())
}

fn save_generation_job_usage_meta(
    db_path: &Path,
    job_id: &str,
    owner_user_id: Option<&str>,
    key_id: Option<i64>,
    action: &str,
    resolution: &str,
) {
    let Ok(conn) = open_db_at(db_path) else {
        return;
    };
    let _ = conn.execute(
        "UPDATE ai_generation_jobs SET owner_user_id = ?1, key_id = ?2, usage_action = ?3, usage_resolution = ?4 WHERE job_id = ?5",
        params![owner_user_id, key_id, action, resolution, job_id],
    );
}

fn upgrade_generation_job_to_queued(
    db_path: &Path,
    job_id: &str,
    external_task_id: &str,
    external_task_meta_json: Option<&str>,
) -> Result<(), ManagedError> {
    if let Some(meta_json) = external_task_meta_json {
        validate_persisted_task_meta_json(meta_json)?;
    }
    let conn = open_db_at(db_path)?;
    conn.execute(
        r#"
        UPDATE ai_generation_jobs
        SET
          resumable = 1,
          external_task_id = ?1,
          external_task_meta_json = ?2,
          updated_at = ?3
        WHERE job_id = ?4 AND status = 'running'
        "#,
        params![external_task_id, external_task_meta_json, now_ms(), job_id],
    )
    .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
    Ok(())
}

fn usage_status_for_submit_error(err: &ManagedError) -> &'static str {
    if err.code == ManagedErrorCode::UpstreamTimeout
        || (err.code == ManagedErrorCode::UpstreamError && err.retryable)
    {
        "uncertain"
    } else {
        "failed"
    }
}

#[allow(clippy::too_many_arguments)]
fn record_image_usage_and_spawn_flush(
    db_path: &Path,
    app: Option<&AppHandle>,
    job_id: &str,
    owner_user_id: Option<&str>,
    key_id: Option<i64>,
    public_model_id: &str,
    route_revision: &str,
    action: &str,
    resolution: &str,
    status: &str,
    upstream_task_id: Option<&str>,
    error_code: Option<&str>,
) {
    let Some(key_id) = key_id else {
        return;
    };
    let item = crate::managed::usage::build_image_usage_event(
        job_id,
        key_id,
        public_model_id,
        route_revision,
        action,
        resolution,
        status,
        upstream_task_id,
        error_code,
    );
    crate::managed::usage::enqueue_usage_event(db_path, owner_user_id, &item);
    if let Some(app_handle) = app {
        crate::managed::usage::spawn_usage_outbox_flush(app_handle, db_path.to_path_buf());
    }
}

fn update_generation_job_terminal_if_running(
    db_path: &Path,
    job_id: &str,
    status: &str,
    local_path: Option<&str>,
    error: Option<&ManagedError>,
) -> Result<bool, ManagedError> {
    let conn = open_db_at(db_path)?;
    let rows_affected = conn
        .execute(
            r#"
            UPDATE ai_generation_jobs
            SET
              status = ?1,
              result = ?2,
              error = ?3,
              error_retryable = ?4,
              external_task_id = NULL,
              external_task_meta_json = NULL,
              poll_retry_count = 0,
              next_poll_at = NULL,
              recovery_requires_manual_requery = 0,
              recovery_error = NULL,
              updated_at = ?5
            WHERE job_id = ?6 AND status = 'running'
            "#,
            params![
                status,
                local_path,
                error.map(|e| e.code.as_str()),
                error.map(|e| if e.retryable { 1_i64 } else { 0_i64 }),
                now_ms(),
                job_id
            ],
        )
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;
    // Non-blocking passive checkpoint; only truncate when no live readers are blocking WAL.
    if let Ok((busy, log, checkpointed)) = conn.query_row(
        "PRAGMA wal_checkpoint(PASSIVE)",
        [],
        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?)),
    ) {
        if busy == 0 && log > 0 && checkpointed == log {
            let _ = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
        }
    }
    Ok(rows_affected > 0)
}

fn update_generation_job_poll_recovery(
    db_path: &Path,
    job_id: &str,
    recovery: &PollRecovery,
) -> Result<bool, ManagedError> {
    let conn = open_db_at(db_path)?;
    let rows_affected = conn
        .execute(
            r#"
            UPDATE ai_generation_jobs
            SET
              poll_retry_count = ?1,
              next_poll_at = ?2,
              recovery_requires_manual_requery = ?3,
              recovery_error = ?4,
              updated_at = ?5
            WHERE job_id = ?6 AND status = 'running'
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
    Ok(rows_affected > 0)
}

fn clear_generation_job_poll_recovery(db_path: &Path, job_id: &str) -> Result<bool, ManagedError> {
    update_generation_job_poll_recovery(db_path, job_id, &clear_poll_recovery())
}

fn touch_generation_job(db_path: &Path, job_id: &str) -> Result<(), ManagedError> {
    let conn = open_db_at(db_path)?;
    conn.execute(
        "UPDATE ai_generation_jobs SET updated_at = ?1 WHERE job_id = ?2 AND status = 'running'",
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
              owner_user_id,
              key_id,
              usage_action,
              usage_resolution,
              output_scope,
              status,
              resumable,
              external_task_id,
              external_task_meta_json,
              result,
              error,
              error_retryable,
              poll_retry_count,
              next_poll_at,
              recovery_requires_manual_requery,
              recovery_error
            FROM ai_generation_jobs
            WHERE job_id = ?1 AND job_kind = 'image'
            LIMIT 1
            "#,
        )
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))?;

    let result = stmt.query_row(params![job_id], |row| {
        let error_retryable_raw: Option<i64> = row.get(14)?;
        Ok(GenerationJobRecord {
            job_id: row.get(0)?,
            public_model_id: row.get(1)?,
            route_revision: row.get(2)?,
            owner_user_id: row.get(3)?,
            key_id: row.get(4)?,
            usage_action: row.get(5)?,
            usage_resolution: row.get(6)?,
            output_scope: row.get(7)?,
            status: row.get(8)?,
            resumable: row.get::<_, i64>(9)? != 0,
            external_task_id: row.get(10)?,
            external_task_meta_json: row.get(11)?,
            result: row.get(12)?,
            error: row.get(13)?,
            error_retryable: error_retryable_raw.map(|v| v != 0),
            poll_retry_count: row.get::<_, i64>(15)?.clamp(0, i64::from(u32::MAX)) as u32,
            next_poll_at: row.get(16)?,
            recovery_requires_manual_requery: row.get::<_, i64>(17)? != 0,
            recovery_error: row.get(18)?,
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

pub(crate) fn is_job_still_running(db_path: &Path, job_id: &str) -> Result<bool, ManagedError> {
    open_db_at(db_path)?
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM ai_generation_jobs WHERE job_id = ?1 AND status = 'running')",
            [job_id],
            |row| row.get(0),
        )
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))
}

fn current_job_or_fallback(db_path: &Path, job_id: &str, fallback: PublicJob) -> PublicJob {
    get_generation_job(db_path, job_id)
        .ok()
        .flatten()
        .map(|record| public_job_from_record(&record))
        .unwrap_or(fallback)
}

fn defer_job_after_epoch_change(
    db_path: &Path,
    record: &mut GenerationJobRecord,
) -> Result<PublicJob, ManagedError> {
    let err = ManagedError::retryable(ManagedErrorCode::AuthExpired);
    let recovery = PollRecovery {
        retry_count: record.poll_retry_count.saturating_add(1),
        next_poll_at: None,
        requires_manual_requery: false,
        last_error: Some(err.code.as_str().to_string()),
    };
    let updated = update_generation_job_poll_recovery(db_path, record.job_id.as_str(), &recovery)?;
    if !updated {
        return Ok(current_job_or_fallback(
            db_path,
            record.job_id.as_str(),
            public_job_from_record(record),
        ));
    }
    record.poll_retry_count = recovery.retry_count;
    record.next_poll_at = None;
    record.recovery_requires_manual_requery = false;
    record.recovery_error = recovery.last_error;
    let mut public = public_job_from_record(record);
    public.error = Some(err);
    Ok(public)
}

fn finish_job_auth_expired_if_running(
    db_path: &Path,
    job_id: &str,
) -> Result<PublicJob, ManagedError> {
    let prev = get_generation_job(db_path, job_id).ok().flatten();
    let err = ManagedError::retryable(ManagedErrorCode::AuthExpired);
    let updated =
        update_generation_job_terminal_if_running(db_path, job_id, "failed", None, Some(&err))?;
    if updated {
        if let Some(rec) = prev {
            if let (Some(public_model_id), Some(route_revision)) = (
                rec.public_model_id.as_deref(),
                rec.route_revision.as_deref(),
            ) {
                record_image_usage_and_spawn_flush(
                    db_path,
                    None,
                    rec.job_id.as_str(),
                    rec.owner_user_id.as_deref(),
                    rec.key_id,
                    public_model_id,
                    route_revision,
                    rec.usage_action.as_deref().unwrap_or("generate"),
                    rec.usage_resolution.as_deref().unwrap_or(""),
                    "uncertain",
                    rec.external_task_id.as_deref(),
                    Some(ManagedErrorCode::AuthExpired.as_str()),
                );
            }
        }
    }
    let fallback = PublicJob {
        job_id: job_id.to_string(),
        status: "failed".to_string(),
        local_path: None,
        error: Some(err),
        recovery: None,
    };
    if updated {
        Ok(fallback)
    } else {
        Ok(current_job_or_fallback(db_path, job_id, fallback))
    }
}

fn public_job_from_record(record: &GenerationJobRecord) -> PublicJob {
    let error = record
        .error
        .as_deref()
        .map(|code| managed_error_from_stored_code(code, record.error_retryable));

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
    app: Option<&AppHandle>,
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
    let updated =
        update_generation_job_poll_recovery(db_path, record.job_id.as_str(), &recovery)?;
    if !updated {
        return Ok(current_job_or_fallback(
            db_path,
            record.job_id.as_str(),
            public_job_from_record(record),
        ));
    }
    record.poll_retry_count = recovery.retry_count;
    record.next_poll_at = recovery.next_poll_at;
    record.recovery_requires_manual_requery = recovery.requires_manual_requery;
    record.recovery_error = recovery.last_error;
    if record.recovery_requires_manual_requery {
        if let (Some(public_model_id), Some(route_revision)) = (
            record.public_model_id.as_deref(),
            record.route_revision.as_deref(),
        ) {
            record_image_usage_and_spawn_flush(
                db_path,
                app,
                record.job_id.as_str(),
                record.owner_user_id.as_deref(),
                record.key_id,
                public_model_id,
                route_revision,
                record.usage_action.as_deref().unwrap_or("generate"),
                record.usage_resolution.as_deref().unwrap_or(""),
                "uncertain",
                record.external_task_id.as_deref(),
                Some(code_str),
            );
        }
    }
    Ok(public_job_from_record(record))
}

fn resolve_output_dir_for_job(
    env: &JobRuntimeEnv,
    app: Option<&AppHandle>,
    output_scope: &OutputScope,
) -> Result<PathBuf, ManagedError> {
    match (app, output_scope) {
        (Some(app_handle), OutputScope::BatchCrop { batch_id }) => {
            crate::commands::batch_image_crop::batch_cache_dir(app_handle, batch_id)
                .map_err(|_| ManagedError::retryable(ManagedErrorCode::DownloadFailed))
        }
        _ => env.resolve_output_dir(output_scope),
    }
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
    let profile = ImageRequestProfile::from_route_value(route.adapter, &route.request_profile);
    if input.transparent_background
        && (route.adapter == Adapter::OpenaiChat
            || profile.resolve_background(true).is_none()
            || profile.resolve_output_format().is_some_and(|format| {
                format.eq_ignore_ascii_case("jpeg") || format.eq_ignore_ascii_case("jpg")
            }))
    {
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    }
    if route.adapter == Adapter::OpenaiChat {
        return Err(ManagedError::non_retryable(
            ManagedErrorCode::ModelUnavailable,
        ));
    }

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

    let owner_user_id = state.session().map(|s| s.account.user_id);
    let usage_action = if input.reference_images.is_empty() {
        "generate".to_string()
    } else {
        "edit".to_string()
    };
    let usage_resolution = input.resolution.clone();

    let req = ManagedImageRequest {
        job_id: job_id.clone(),
        prompt: input.prompt,
        aspect_ratio: input.aspect_ratio,
        resolution: input.resolution,
        reference_images: input.reference_images,
        transparent_background: input.transparent_background,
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
            save_generation_job_usage_meta(
                &env.db_path,
                job_id.as_str(),
                owner_user_id.as_deref(),
                route.key_id,
                usage_action.as_str(),
                usage_resolution.as_str(),
            );

            let spawned_env = env.clone();
            let spawned_job_id = job_id.clone();
            let spawned_public_model_id = snapshot.public_model_id.clone();
            let spawned_scope = input.output_scope.clone();
            let spawned_app = app.clone();
            let spawned_owner_user_id = owner_user_id.clone();
            let spawned_action = usage_action.clone();
            let spawned_resolution = usage_resolution.clone();
            let submitted_epoch = snapshot.epoch;
            let dispatch = tracing::dispatcher::get_default(|d| d.clone());

            let mut active_guard = active_sync_jobs().write().await;
            let handle = tokio::spawn(tracing::instrument::WithSubscriber::with_subscriber(
                async move {
                    let submit_result = async {
                        let client = build_upstream_client(spawned_env.sync_timeout)?;
                        submit_managed_openai_image(&client, &route, &req).await
                    }
                    .await;

                    match submit_result {
                        Ok(ManagedTaskSubmission::Succeeded(image_source)) => {
                            // Upstream returned a valid image and billed this key; record before local download/cancel checks.
                            record_image_usage_and_spawn_flush(
                                &spawned_env.db_path,
                                spawned_app.as_ref(),
                                spawned_job_id.as_str(),
                                spawned_owner_user_id.as_deref(),
                                route.key_id,
                                spawned_public_model_id.as_str(),
                                route.revision.as_str(),
                                spawned_action.as_str(),
                                spawned_resolution.as_str(),
                                "succeeded",
                                None,
                                None,
                            );
                            if !is_job_still_running(&spawned_env.db_path, spawned_job_id.as_str())
                                .unwrap_or(false)
                            {
                                active_sync_jobs()
                                    .write()
                                    .await
                                    .remove(spawned_job_id.as_str());
                                return;
                            }
                            let prepared = crate::commands::image::download_and_prepare_generated_image(
                                &route,
                                image_source.as_str(),
                                spawned_job_id.as_str(),
                                spawned_env.async_timeout,
                            )
                            .await;
                            match prepared {
                                Ok(prepared_img) => {
                                    if !is_job_still_running(
                                        &spawned_env.db_path,
                                        spawned_job_id.as_str(),
                                    )
                                    .unwrap_or(false)
                                    {
                                        active_sync_jobs()
                                            .write()
                                            .await
                                            .remove(spawned_job_id.as_str());
                                        return;
                                    }
                                    let output_dir = match resolve_output_dir_for_job(
                                        &spawned_env,
                                        spawned_app.as_ref(),
                                        &spawned_scope,
                                    ) {
                                        Ok(dir) => dir,
                                        Err(err) => {
                                            let _ = update_generation_job_terminal_if_running(
                                                &spawned_env.db_path,
                                                spawned_job_id.as_str(),
                                                "failed",
                                                None,
                                                Some(&err),
                                            );
                                            active_sync_jobs()
                                                .write()
                                                .await
                                                .remove(spawned_job_id.as_str());
                                            return;
                                        }
                                    };
                                    match crate::commands::image::persist_prepared_generated_image(
                                        prepared_img,
                                        output_dir,
                                        spawned_public_model_id,
                                        spawned_job_id.clone(),
                                    )
                                    .await
                                    {
                                        Ok(local_path) => {
                                            let updated = update_generation_job_terminal_if_running(
                                                &spawned_env.db_path,
                                                spawned_job_id.as_str(),
                                                "succeeded",
                                                Some(local_path.as_str()),
                                                None,
                                            )
                                            .unwrap_or(false);
                                            if !updated {
                                                let _ = std::fs::remove_file(&local_path);
                                            }
                                        }
                                        Err(err) => {
                                            let _ = update_generation_job_terminal_if_running(
                                                &spawned_env.db_path,
                                                spawned_job_id.as_str(),
                                                "failed",
                                                None,
                                                Some(&err),
                                            );
                                        }
                                    }
                                }
                                Err(err) => {
                                    let _ = update_generation_job_terminal_if_running(
                                        &spawned_env.db_path,
                                        spawned_job_id.as_str(),
                                        "failed",
                                        None,
                                        Some(&err),
                                    );
                                }
                            }
                        }
                        Ok(ManagedTaskSubmission::Queued(handle)) => {
                            record_image_usage_and_spawn_flush(
                                &spawned_env.db_path,
                                spawned_app.as_ref(),
                                spawned_job_id.as_str(),
                                spawned_owner_user_id.as_deref(),
                                route.key_id,
                                spawned_public_model_id.as_str(),
                                route.revision.as_str(),
                                spawned_action.as_str(),
                                spawned_resolution.as_str(),
                                "uncertain",
                                Some(handle.task_id.as_str()),
                                Some("unexpected_async_receipt"),
                            );
                            let err = ManagedError::retryable(ManagedErrorCode::UpstreamError);
                            let _ = update_generation_job_terminal_if_running(
                                &spawned_env.db_path,
                                spawned_job_id.as_str(),
                                "failed",
                                None,
                                Some(&err),
                            );
                        }
                        Err(err) => {
                            if err.code != ManagedErrorCode::InvalidInput {
                                let usage_status = usage_status_for_submit_error(&err);
                                record_image_usage_and_spawn_flush(
                                    &spawned_env.db_path,
                                    spawned_app.as_ref(),
                                    spawned_job_id.as_str(),
                                    spawned_owner_user_id.as_deref(),
                                    route.key_id,
                                    spawned_public_model_id.as_str(),
                                    route.revision.as_str(),
                                    spawned_action.as_str(),
                                    spawned_resolution.as_str(),
                                    usage_status,
                                    None,
                                    Some(err.code.as_str()),
                                );
                            }
                            let _ = update_generation_job_terminal_if_running(
                                &spawned_env.db_path,
                                spawned_job_id.as_str(),
                                "failed",
                                None,
                                Some(&err),
                            );
                        }
                    }

                    active_sync_jobs()
                        .write()
                        .await
                        .remove(spawned_job_id.as_str());
                },
                dispatch,
            ));

            active_guard.insert(
                job_id.clone(),
                ActiveSyncJob {
                    abort_handle: handle.abort_handle(),
                    submitted_epoch,
                },
            );
            drop(active_guard);

            Ok(job_id)
        }
        Adapter::OpenaiImageAsync | Adapter::GeminiImage => {
            let expected_epoch = snapshot.epoch;
            let client = build_upstream_client(env.async_timeout)?;
            // Persist a running job record BEFORE sending the HTTP request so a mid-flight app
            // close or crash leaves a recoverable/auditable row instead of silently losing billing.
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
            save_generation_job_usage_meta(
                &env.db_path,
                job_id.as_str(),
                owner_user_id.as_deref(),
                route.key_id,
                usage_action.as_str(),
                usage_resolution.as_str(),
            );

            let submission_result = match route.adapter {
                Adapter::OpenaiImageAsync => submit_managed_openai_image(&client, &route, &req).await,
                Adapter::GeminiImage => submit_managed_gemini_image(&client, &route, &req).await,
                _ => unreachable!(),
            };
            let submission = match submission_result {
                Ok(submission) => submission,
                Err(err) => {
                    if err.code != ManagedErrorCode::InvalidInput {
                        let usage_status = usage_status_for_submit_error(&err);
                        record_image_usage_and_spawn_flush(
                            &env.db_path,
                            app.as_ref(),
                            job_id.as_str(),
                            owner_user_id.as_deref(),
                            route.key_id,
                            snapshot.public_model_id.as_str(),
                            route.revision.as_str(),
                            usage_action.as_str(),
                            usage_resolution.as_str(),
                            usage_status,
                            None,
                            Some(err.code.as_str()),
                        );
                    }
                    let _ = update_generation_job_terminal_if_running(
                        &env.db_path,
                        job_id.as_str(),
                        "failed",
                        None,
                        Some(&err),
                    );
                    return Err(err);
                }
            };

            match submission {
                ManagedTaskSubmission::Queued(handle) => {
                    if let Some(status_path) = handle.status_path.as_deref() {
                        if let Err(err) = assert_origin_free_path(status_path) {
                            record_image_usage_and_spawn_flush(
                                &env.db_path,
                                app.as_ref(),
                                job_id.as_str(),
                                owner_user_id.as_deref(),
                                route.key_id,
                                snapshot.public_model_id.as_str(),
                                route.revision.as_str(),
                                usage_action.as_str(),
                                usage_resolution.as_str(),
                                "uncertain",
                                Some(handle.task_id.as_str()),
                                Some(err.code.as_str()),
                            );
                            let _ = update_generation_job_terminal_if_running(
                                &env.db_path,
                                job_id.as_str(),
                                "failed",
                                None,
                                Some(&err),
                            );
                            return Err(err);
                        }
                    }
                    if let Some(result_path) = handle.result_path.as_deref() {
                        if let Err(err) = assert_origin_free_path(result_path) {
                            record_image_usage_and_spawn_flush(
                                &env.db_path,
                                app.as_ref(),
                                job_id.as_str(),
                                owner_user_id.as_deref(),
                                route.key_id,
                                snapshot.public_model_id.as_str(),
                                route.revision.as_str(),
                                usage_action.as_str(),
                                usage_resolution.as_str(),
                                "uncertain",
                                Some(handle.task_id.as_str()),
                                Some(err.code.as_str()),
                            );
                            let _ = update_generation_job_terminal_if_running(
                                &env.db_path,
                                job_id.as_str(),
                                "failed",
                                None,
                                Some(&err),
                            );
                            return Err(err);
                        }
                    }
                    let meta = PersistedTaskMeta {
                        status_path: handle.status_path,
                        result_path: handle.result_path,
                    };
                    let meta_json = if meta.status_path.is_some() || meta.result_path.is_some() {
                        serde_json::to_string(&meta).ok()
                    } else {
                        None
                    };
                    upgrade_generation_job_to_queued(
                        &env.db_path,
                        job_id.as_str(),
                        handle.task_id.as_str(),
                        meta_json.as_deref(),
                    )?;
                    Ok(job_id)
                }
                ManagedTaskSubmission::Succeeded(image_source) => {
                    // Upstream already returned an image and billed this key; record before epoch/download checks.
                    record_image_usage_and_spawn_flush(
                        &env.db_path,
                        app.as_ref(),
                        job_id.as_str(),
                        owner_user_id.as_deref(),
                        route.key_id,
                        snapshot.public_model_id.as_str(),
                        route.revision.as_str(),
                        usage_action.as_str(),
                        usage_resolution.as_str(),
                        "succeeded",
                        None,
                        None,
                    );
                    if state.epoch() != expected_epoch {
                        let auth_err = ManagedError::non_retryable(ManagedErrorCode::AuthExpired);
                        let _ = update_generation_job_terminal_if_running(
                            &env.db_path,
                            job_id.as_str(),
                            "failed",
                            None,
                            Some(&auth_err),
                        );
                        return Err(auth_err);
                    }
                    let prepared = match crate::commands::image::download_and_prepare_generated_image(
                        &route,
                        image_source.as_str(),
                        job_id.as_str(),
                        env.async_timeout,
                    )
                    .await
                    {
                        Ok(img) => img,
                        Err(err) => {
                            let _ = update_generation_job_terminal_if_running(
                                &env.db_path,
                                job_id.as_str(),
                                "failed",
                                None,
                                Some(&err),
                            );
                            return Err(err);
                        }
                    };
                    if state.epoch() != expected_epoch {
                        let auth_err = ManagedError::non_retryable(ManagedErrorCode::AuthExpired);
                        let _ = update_generation_job_terminal_if_running(
                            &env.db_path,
                            job_id.as_str(),
                            "failed",
                            None,
                            Some(&auth_err),
                        );
                        return Err(auth_err);
                    }
                    let output_dir = match resolve_output_dir_for_job(
                        &env,
                        app.as_ref(),
                        &input.output_scope,
                    ) {
                        Ok(dir) => dir,
                        Err(err) => {
                            let _ = update_generation_job_terminal_if_running(
                                &env.db_path,
                                job_id.as_str(),
                                "failed",
                                None,
                                Some(&err),
                            );
                            return Err(err);
                        }
                    };
                    match crate::commands::image::persist_prepared_generated_image(
                        prepared,
                        output_dir,
                        snapshot.public_model_id.clone(),
                        job_id.clone(),
                    )
                    .await
                    {
                        Ok(local_path) => {
                            if state.epoch() != expected_epoch {
                                let _ = std::fs::remove_file(&local_path);
                                let auth_err =
                                    ManagedError::non_retryable(ManagedErrorCode::AuthExpired);
                                let _ = update_generation_job_terminal_if_running(
                                    &env.db_path,
                                    job_id.as_str(),
                                    "failed",
                                    None,
                                    Some(&auth_err),
                                );
                                return Err(auth_err);
                            }
                            let _ = update_generation_job_terminal_if_running(
                                &env.db_path,
                                job_id.as_str(),
                                "succeeded",
                                Some(local_path.as_str()),
                                None,
                            )?;
                            Ok(job_id)
                        }
                        Err(err) => {
                            let _ = update_generation_job_terminal_if_running(
                                &env.db_path,
                                job_id.as_str(),
                                "failed",
                                None,
                                Some(&err),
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
    // V8: single-flight per job_id so concurrent polls cannot double-download or double-write.
    let job_lock = job_poll_lock(job_id.as_str());
    let _poll_guard = job_lock.lock().await;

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
        let active_epoch = active_sync_jobs()
            .read()
            .await
            .get(record.job_id.as_str())
            .map(|entry| entry.submitted_epoch);
        if let Some(submitted_epoch) = active_epoch {
            if submitted_epoch != state.epoch() {
                if let Some(entry) = active_sync_jobs().write().await.remove(record.job_id.as_str())
                {
                    entry.abort_handle.abort();
                }
                return finish_job_auth_expired_if_running(&env.db_path, record.job_id.as_str());
            }
            let _ = touch_generation_job(&env.db_path, record.job_id.as_str());
            return Ok(public_job_from_record(&record));
        }

        let err = ManagedError::retryable(ManagedErrorCode::UpstreamError);
        if let (Some(public_model_id), Some(route_revision)) = (
            record.public_model_id.as_deref(),
            record.route_revision.as_deref(),
        ) {
            record_image_usage_and_spawn_flush(
                &env.db_path,
                app.as_ref(),
                record.job_id.as_str(),
                record.owner_user_id.as_deref(),
                record.key_id,
                public_model_id,
                route_revision,
                record.usage_action.as_deref().unwrap_or("generate"),
                record.usage_resolution.as_deref().unwrap_or(""),
                "uncertain",
                None,
                Some("sync_interrupted"),
            );
        }
        let updated = update_generation_job_terminal_if_running(
            &env.db_path,
            record.job_id.as_str(),
            "failed",
            None,
            Some(&err),
        )?;
        let fallback = PublicJob {
            job_id: record.job_id.clone(),
            status: "failed".to_string(),
            local_path: None,
            error: Some(err),
            recovery: None,
        };
        return Ok(if updated {
            fallback
        } else {
            current_job_or_fallback(&env.db_path, record.job_id.as_str(), fallback)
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
        let updated = update_generation_job_terminal_if_running(
            &env.db_path,
            record.job_id.as_str(),
            "failed",
            None,
            Some(&err),
        )?;
        let fallback = PublicJob {
            job_id: record.job_id.clone(),
            status: "failed".to_string(),
            local_path: None,
            error: Some(err),
            recovery: None,
        };
        return Ok(if updated {
            fallback
        } else {
            current_job_or_fallback(&env.db_path, record.job_id.as_str(), fallback)
        });
    };

    let output_scope: OutputScope = match serde_json::from_str(&output_scope_raw) {
        Ok(scope) => scope,
        Err(_) => {
            let err = ManagedError::non_retryable(ManagedErrorCode::InvalidInput);
            let updated = update_generation_job_terminal_if_running(
                &env.db_path,
                record.job_id.as_str(),
                "failed",
                None,
                Some(&err),
            )?;
            let fallback = PublicJob {
                job_id: record.job_id.clone(),
                status: "failed".to_string(),
                local_path: None,
                error: Some(err),
                recovery: None,
            };
            return Ok(if updated {
                fallback
            } else {
                current_job_or_fallback(&env.db_path, record.job_id.as_str(), fallback)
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
            record_image_usage_and_spawn_flush(
                &env.db_path,
                app.as_ref(),
                record.job_id.as_str(),
                record.owner_user_id.as_deref(),
                record.key_id,
                public_model_id.as_str(),
                route_revision.as_str(),
                record.usage_action.as_deref().unwrap_or("generate"),
                record.usage_resolution.as_deref().unwrap_or(""),
                "uncertain",
                Some(task_id.as_str()),
                Some(ManagedErrorCode::RouteChanged.as_str()),
            );
            let rc_err = ManagedError::non_retryable(ManagedErrorCode::RouteChanged);
            let updated = update_generation_job_terminal_if_running(
                &env.db_path,
                record.job_id.as_str(),
                "failed",
                None,
                Some(&rc_err),
            )?;
            let fallback = PublicJob {
                job_id: record.job_id.clone(),
                status: "failed".to_string(),
                local_path: None,
                error: Some(rc_err),
                recovery: None,
            };
            return Ok(if updated {
                fallback
            } else {
                current_job_or_fallback(&env.db_path, record.job_id.as_str(), fallback)
            });
        }
        Err(err)
            if err.code == ManagedErrorCode::ControlPlaneUnavailable || err.retryable =>
        {
            return recover_generation_job_after_transient_poll_failure(
                &env.db_path,
                app.as_ref(),
                &mut record,
                err,
            );
        }
        Err(err) => {
            return Err(err);
        }
    };

    let expected_epoch = snapshot.epoch;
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
            if state.epoch() != expected_epoch {
                return defer_job_after_epoch_change(&env.db_path, &mut record);
            }
            let updated = clear_generation_job_poll_recovery(&env.db_path, record.job_id.as_str())?;
            if !updated {
                return Ok(current_job_or_fallback(
                    &env.db_path,
                    record.job_id.as_str(),
                    public_job_from_record(&record),
                ));
            }
            record.poll_retry_count = 0;
            record.next_poll_at = None;
            record.recovery_requires_manual_requery = false;
            record.recovery_error = None;
            Ok(public_job_from_record(&record))
        }
        Ok(ManagedTaskPollResult::Succeeded(image_source)) => {
            // Upstream marked the task succeeded and billed this key; record before epoch/cancel/download checks.
            record_image_usage_and_spawn_flush(
                &env.db_path,
                app.as_ref(),
                record.job_id.as_str(),
                record.owner_user_id.as_deref(),
                record.key_id.or(snapshot.route.key_id),
                public_model_id.as_str(),
                route_revision.as_str(),
                record.usage_action.as_deref().unwrap_or("generate"),
                record.usage_resolution.as_deref().unwrap_or(""),
                "succeeded",
                Some(handle.task_id.as_str()),
                None,
            );
            // Pre-download check: verify session epoch and job still running before downloading or writing.
            if state.epoch() != expected_epoch {
                return defer_job_after_epoch_change(&env.db_path, &mut record);
            }
            if !is_job_still_running(&env.db_path, record.job_id.as_str())? {
                return Ok(current_job_or_fallback(
                    &env.db_path,
                    record.job_id.as_str(),
                    public_job_from_record(&record),
                ));
            }

            let prepared = match crate::commands::image::download_and_prepare_generated_image(
                &snapshot.route,
                image_source.as_str(),
                record.job_id.as_str(),
                env.async_timeout,
            )
            .await
            {
                Ok(prepared) => prepared,
                Err(err) => {
                    if state.epoch() != expected_epoch {
                        return defer_job_after_epoch_change(&env.db_path, &mut record);
                    }
                    let updated = update_generation_job_terminal_if_running(
                        &env.db_path,
                        record.job_id.as_str(),
                        "failed",
                        None,
                        Some(&err),
                    )?;
                    let fallback = PublicJob {
                        job_id: record.job_id.clone(),
                        status: "failed".to_string(),
                        local_path: None,
                        error: Some(err),
                        recovery: None,
                    };
                    return Ok(if updated {
                        fallback
                    } else {
                        current_job_or_fallback(&env.db_path, record.job_id.as_str(), fallback)
                    });
                }
            };

            // Pre-write check: verify session epoch and job still running right before touching disk.
            if state.epoch() != expected_epoch {
                return defer_job_after_epoch_change(&env.db_path, &mut record);
            }
            if !is_job_still_running(&env.db_path, record.job_id.as_str())? {
                return Ok(current_job_or_fallback(
                    &env.db_path,
                    record.job_id.as_str(),
                    public_job_from_record(&record),
                ));
            }

            let output_dir = match resolve_output_dir_for_job(&env, app.as_ref(), &output_scope) {
                Ok(dir) => dir,
                Err(err) => {
                    let updated = update_generation_job_terminal_if_running(
                        &env.db_path,
                        record.job_id.as_str(),
                        "failed",
                        None,
                        Some(&err),
                    )?;
                    let fallback = PublicJob {
                        job_id: record.job_id.clone(),
                        status: "failed".to_string(),
                        local_path: None,
                        error: Some(err),
                        recovery: None,
                    };
                    return Ok(if updated {
                        fallback
                    } else {
                        current_job_or_fallback(&env.db_path, record.job_id.as_str(), fallback)
                    });
                }
            };

            match crate::commands::image::persist_prepared_generated_image(
                prepared,
                output_dir,
                public_model_id,
                record.job_id.clone(),
            )
            .await
            {
                Ok(local_path) => {
                    if state.epoch() != expected_epoch {
                        let _ = std::fs::remove_file(&local_path);
                        return defer_job_after_epoch_change(&env.db_path, &mut record);
                    }
                    let updated = update_generation_job_terminal_if_running(
                        &env.db_path,
                        record.job_id.as_str(),
                        "succeeded",
                        Some(local_path.as_str()),
                        None,
                    )?;
                    if !updated {
                        let _ = std::fs::remove_file(&local_path);
                        return Ok(current_job_or_fallback(
                            &env.db_path,
                            record.job_id.as_str(),
                            public_job_from_record(&record),
                        ));
                    }
                    Ok(PublicJob {
                        job_id: record.job_id,
                        status: "succeeded".to_string(),
                        local_path: Some(local_path),
                        error: None,
                        recovery: None,
                    })
                }
                Err(err) => {
                    let updated = update_generation_job_terminal_if_running(
                        &env.db_path,
                        record.job_id.as_str(),
                        "failed",
                        None,
                        Some(&err),
                    )?;
                    let fallback = PublicJob {
                        job_id: record.job_id.clone(),
                        status: "failed".to_string(),
                        local_path: None,
                        error: Some(err),
                        recovery: None,
                    };
                    Ok(if updated {
                        fallback
                    } else {
                        current_job_or_fallback(&env.db_path, record.job_id.as_str(), fallback)
                    })
                }
            }
        }
        Ok(ManagedTaskPollResult::Failed(err)) => {
            record_image_usage_and_spawn_flush(
                &env.db_path,
                app.as_ref(),
                record.job_id.as_str(),
                record.owner_user_id.as_deref(),
                record.key_id.or(snapshot.route.key_id),
                public_model_id.as_str(),
                route_revision.as_str(),
                record.usage_action.as_deref().unwrap_or("generate"),
                record.usage_resolution.as_deref().unwrap_or(""),
                "failed",
                Some(handle.task_id.as_str()),
                Some(err.code.as_str()),
            );
            let updated = update_generation_job_terminal_if_running(
                &env.db_path,
                record.job_id.as_str(),
                "failed",
                None,
                Some(&err),
            )?;
            let fallback = PublicJob {
                job_id: record.job_id.clone(),
                status: "failed".to_string(),
                local_path: None,
                error: Some(err),
                recovery: None,
            };
            Ok(if updated {
                fallback
            } else {
                current_job_or_fallback(&env.db_path, record.job_id.as_str(), fallback)
            })
        }
        Err(err) if err.retryable => recover_generation_job_after_transient_poll_failure(
            &env.db_path,
            app.as_ref(),
            &mut record,
            err,
        ),
        Err(err) => {
            record_image_usage_and_spawn_flush(
                &env.db_path,
                app.as_ref(),
                record.job_id.as_str(),
                record.owner_user_id.as_deref(),
                record.key_id.or(snapshot.route.key_id),
                public_model_id.as_str(),
                route_revision.as_str(),
                record.usage_action.as_deref().unwrap_or("generate"),
                record.usage_resolution.as_deref().unwrap_or(""),
                "uncertain",
                Some(handle.task_id.as_str()),
                Some(err.code.as_str()),
            );
            let updated = update_generation_job_terminal_if_running(
                &env.db_path,
                record.job_id.as_str(),
                "failed",
                None,
                Some(&err),
            )?;
            let fallback = PublicJob {
                job_id: record.job_id.clone(),
                status: "failed".to_string(),
                local_path: None,
                error: Some(err),
                recovery: None,
            };
            Ok(if updated {
                fallback
            } else {
                current_job_or_fallback(&env.db_path, record.job_id.as_str(), fallback)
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

    let cancel_err = ManagedError::non_retryable(ManagedErrorCode::Cancelled);
    let updated = update_generation_job_terminal_if_running(
        &env.db_path,
        job_id.as_str(),
        "cancelled",
        None,
        Some(&cancel_err),
    )?;
    if !updated {
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    }

    // Local cancellation does not abort upstream execution; record uncertain so billing can be verified.
    if let (Some(public_model_id), Some(route_revision)) = (
        record.public_model_id.as_deref(),
        record.route_revision.as_deref(),
    ) {
        record_image_usage_and_spawn_flush(
            &env.db_path,
            None,
            record.job_id.as_str(),
            record.owner_user_id.as_deref(),
            record.key_id,
            public_model_id,
            route_revision,
            record.usage_action.as_deref().unwrap_or("generate"),
            record.usage_resolution.as_deref().unwrap_or(""),
            "uncertain",
            record.external_task_id.as_deref(),
            Some(ManagedErrorCode::Cancelled.as_str()),
        );
    }

    if let Some(entry) = active_sync_jobs().write().await.remove(job_id.as_str()) {
        entry.abort_handle.abort();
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
    cancel_generate_image_job_with_env(&env, job_id).await?;
    crate::managed::usage::spawn_usage_outbox_flush(&app, env.db_path);
    Ok(())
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
            "owner_user_id",
            "key_id",
            "usage_action",
            "usage_resolution",
            "output_scope",
            "error_retryable",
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
            owner_user_id: Some("7".to_string()),
            key_id: Some(1),
            usage_action: Some("generate".to_string()),
            usage_resolution: Some("2K".to_string()),
            output_scope: Some(r#"{"type":"project","project_id":"p1"}"#.to_string()),
            status: "running".to_string(),
            resumable: true,
            external_task_id: Some("upstream-task-SENTINEL-999".to_string()),
            external_task_meta_json: Some(r#"{"status_path":"/v1/images/t"}"#.to_string()),
            result: None,
            error: None,
            error_retryable: None,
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

    async fn assert_transparent_input_rejected(adapter: &str, profile: Value) {
        let (root, env) = temp_runtime_env();
        let mut cp = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;
        let never = upstream.mock("POST", mockito::Matcher::Any).expect(0).create_async().await;
        let state = setup_managed_state_with_models(&mut cp, json!([{
            "public_model_id": "studio-test", "display_name": "Studio Test", "capability": "image", "sort_order": 1,
            "route": {
                "revision": "rev-0", "adapter_type": adapter, "base_url": upstream.url(), "auth_type": "bearer",
                "api_key": "test-key-SENTINEL-491af7", "upstream_model_id": "studio-wire", "extra_headers": {},
                "request_profile": profile
            }
        }])).await;
        let mut input: ImageJobInput = serde_json::from_value(json!({
            "public_model_id": "studio-test", "prompt": "test", "aspect_ratio": "1:1", "resolution": "2K",
            "output_scope": {"type":"project", "project_id":"test-proj"}
        })).unwrap();
        assert!(!input.transparent_background);
        if adapter == "openai_chat" {
            let err = submit_generate_image_job_with_env(env.clone(), None, &state, input.clone()).await.unwrap_err();
            assert_eq!(err, ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable));
        }
        input.transparent_background = true;
        let err = submit_generate_image_job_with_env(env.clone(), None, &state, input).await.unwrap_err();
        assert_eq!(serde_json::to_value(err).unwrap(), json!({"code":"invalid_input", "retryable":false}));
        never.assert_async().await;
        assert!(!env.db_path.exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn transparent_submit_rejects_missing_background_without_upstream() {
        for profile in [json!({}), json!({"background":"omit"})] {
            assert_transparent_input_rejected("openai_image", profile).await;
        }
    }

    #[tokio::test]
    async fn transparent_submit_rejects_jpeg_without_upstream() {
        for format in ["JPEG", "jPg"] {
            assert_transparent_input_rejected("gemini_image", json!({ "background": "TRANSPARENT", "output_format": format })).await;
        }
    }

    #[tokio::test]
    async fn transparent_submit_rejects_chat_without_upstream() {
        assert_transparent_input_rejected("openai_chat", json!({"background":"transparent"})).await;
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
                    "prompt": "sync apple",
                    "background": "transparent"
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
                        "options": {"supports_transparent_background": true},
                        "route": {
                            "revision": "rev-s1",
                            "adapter_type": "openai_image",
                            "base_url": format!("{}/v1", upstream.url()),
                            "auth_type": "bearer",
                            "api_key": sentinel_key,
                            "upstream_model_id": sentinel_upstream_model,
                            "extra_headers": {},
                            "request_profile": {"background": "transparent"}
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

            let catalog = serde_json::to_value(state.catalog().await.unwrap()).unwrap();
            assert_eq!(catalog[0]["options"]["supports_transparent_background"], true);
            let catalog = catalog.to_string();
            for sentinel in [sentinel_key, sentinel_upstream_model, "upstream.invalid", &upstream.url()] {
                assert!(!catalog.contains(sentinel));
            }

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
                    transparent_background: true,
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
                    transparent_background: false,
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
                transparent_background: false,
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
                transparent_background: false,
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
                        transparent_background: false,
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
                    transparent_background: false,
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
                    transparent_background: false,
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

    #[test]
    fn s3_validate_project_id_enforces_ascii_whitelist() {
        for valid in ["proj-1", "project_abc_123", "A9-z_0"] {
            assert!(validate_project_id(valid).is_ok(), "should accept {valid}");
        }
        for invalid in [
            "",
            ".",
            "..",
            "a.b",
            "D:foo",
            "C:\\temp",
            "a/b",
            "a\\b",
            "proj with space",
            "proj\0id",
        ] {
            assert_eq!(
                validate_project_id(invalid),
                Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput)),
                "should reject {invalid:?}"
            );
        }
    }

    #[tokio::test]
    async fn b2_v4_sync_503_and_connection_refused_preserve_retryable_true_in_db_and_get() {
        let (root, env) = temp_runtime_env();
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;

        let _err_503 = upstream
            .mock("POST", "/v1/images/generations")
            .with_status(503)
            .with_header("content-type", "application/json")
            .with_body(r#"{"error":{"code":"unavailable","message":"busy at upstream.invalid"}}"#)
            .expect(1)
            .create_async()
            .await;

        let closed_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let refused_url = format!("http://{}/v1", closed_listener.local_addr().unwrap());
        drop(closed_listener);

        let state = setup_managed_state_with_models(
            &mut cp_server,
            json!([
                {
                    "public_model_id": "studio-sync-503",
                    "display_name": "Sync 503",
                    "capability": "image",
                    "sort_order": 1,
                    "route": {
                        "revision": "rev-503",
                        "adapter_type": "openai_image",
                        "base_url": format!("{}/v1", upstream.url()),
                        "auth_type": "bearer",
                        "api_key": "test-key-SENTINEL-503",
                        "upstream_model_id": "upstream-model-r",
                        "extra_headers": {},
                        "request_profile": {}
                    }
                },
                {
                    "public_model_id": "studio-sync-refused",
                    "display_name": "Sync Refused",
                    "capability": "image",
                    "sort_order": 2,
                    "route": {
                        "revision": "rev-refused",
                        "adapter_type": "openai_image",
                        "base_url": refused_url,
                        "auth_type": "bearer",
                        "api_key": "test-key-SENTINEL-refused",
                        "upstream_model_id": "upstream-model-r",
                        "extra_headers": {},
                        "request_profile": {}
                    }
                }
            ]),
        )
        .await;

        for public_model_id in ["studio-sync-503", "studio-sync-refused"] {
            let job_id = submit_generate_image_job_with_env(
                env.clone(),
                None,
                &state,
                ImageJobInput {
                    public_model_id: public_model_id.to_string(),
                    prompt: "test".to_string(),
                    aspect_ratio: "1:1".to_string(),
                    resolution: "1K".to_string(),
                    reference_images: vec![],
                    output_scope: OutputScope::Project {
                        project_id: "proj-b2".to_string(),
                    },
                    transparent_background: false,
                    extra_params: None,
                },
            )
            .await
            .unwrap();

            let job = loop {
                let j = get_generate_image_job_with_env(
                    env.clone(),
                    None,
                    &state,
                    job_id.clone(),
                    false,
                )
                .await
                .unwrap();
                if j.status != "running" {
                    break j;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            };
            assert_eq!(job.status, "failed");
            assert_eq!(
                job.error,
                Some(ManagedError::retryable(ManagedErrorCode::UpstreamError)),
                "{public_model_id} must preserve retryable=true"
            );

            // Second read (simulating restart) must still return retryable=true
            let reread = get_generate_image_job_with_env(env.clone(), None, &state, job_id, false)
                .await
                .unwrap();
            assert_eq!(
                reread.error,
                Some(ManagedError::retryable(ManagedErrorCode::UpstreamError))
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn v2_live_sqlite_reader_wal_and_old_snapshot_contain_zero_upstream_domain_and_clear_on_terminal()
    {
        let (root, env) = temp_runtime_env();
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;
        let (png_bytes, _) = test_png_with_metadata("wal-clean");

        let sentinel_key = "test-key-SENTINEL-wal-1";
        let sentinel_task = "task-wal-999";
        let upstream_host = upstream.host_with_port().to_string();
        let status_url = format!("HTTP://{upstream_host}/v1/check?view=summary");

        let _sub = upstream
            .mock("POST", "/v1/images/generations")
            .with_status(202)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "task_id": sentinel_task,
                    "status": "running",
                    "status_url": status_url
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let _poll = upstream
            .mock("GET", "/v1/check?view=summary")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "status": "completed",
                    "data": [{ "url": format!("{}/assets/wal.png", upstream.url()) }]
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let _asset = upstream
            .mock("GET", "/assets/wal.png")
            .with_status(200)
            .with_body(png_bytes)
            .expect(1)
            .create_async()
            .await;

        let state = setup_managed_state_with_models(
            &mut cp_server,
            json!([{
                "public_model_id": "studio-wal",
                "display_name": "Studio WAL",
                "capability": "image",
                "sort_order": 1,
                "route": {
                    "revision": "rev-w1",
                    "adapter_type": "openai_image_async",
                    "base_url": format!("{}/v1", upstream.url()),
                    "auth_type": "bearer",
                    "api_key": sentinel_key,
                    "upstream_model_id": "upstream-model-wal",
                    "extra_headers": {},
                    "request_profile": {}
                }
            }]),
        )
        .await;

        // Open a live read transaction pinning old WAL frames
        let reader = open_db_at(&env.db_path).unwrap();
        reader.execute_batch("BEGIN").unwrap();
        let count: i64 = reader
            .query_row("SELECT COUNT(*) FROM ai_generation_jobs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);

        let job_id = submit_generate_image_job_with_env(
            env.clone(),
            None,
            &state,
            ImageJobInput {
                public_model_id: "studio-wal".to_string(),
                prompt: "wal check".to_string(),
                aspect_ratio: "1:1".to_string(),
                resolution: "1K".to_string(),
                reference_images: vec![],
                output_scope: OutputScope::Project {
                    project_id: "proj-wal".to_string(),
                },
                transparent_background: false,
                extra_params: None,
            },
        )
        .await
        .unwrap();

        // Pin a second snapshot reader that sees the queued row while the job completes
        let queued_snapshot = open_db_at(&env.db_path).unwrap();
        queued_snapshot.execute_batch("BEGIN").unwrap();
        let (snap_task_id, snap_meta): (Option<String>, Option<String>) = queued_snapshot
            .query_row(
                "SELECT external_task_id, external_task_meta_json FROM ai_generation_jobs WHERE job_id = ?1",
                [&job_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        // Stored as plain text (not custom-encoded), origin stripped, no scheme/host
        assert_eq!(snap_task_id.as_deref(), Some(sentinel_task));
        assert_eq!(
            snap_meta.as_deref(),
            Some(r#"{"status_path":"/v1/check?view=summary"}"#)
        );

        let job = get_generate_image_job_with_env(env.clone(), None, &state, job_id.clone(), false)
            .await
            .unwrap();
        assert_eq!(job.status, "succeeded");

        // Current row has both task columns cleared to NULL
        let current = get_generation_job(&env.db_path, &job_id).unwrap().unwrap();
        assert_eq!(current.external_task_id, None);
        assert_eq!(current.external_task_meta_json, None);

        // Old snapshot columns + raw DB + raw -wal contain ZERO upstream host/scheme/domain/key/model
        let (old_task_id, old_meta): (Option<String>, Option<String>) = queued_snapshot
            .query_row(
                "SELECT external_task_id, external_task_meta_json FROM ai_generation_jobs WHERE job_id = ?1",
                [&job_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        let snapshot_joined = format!(
            "{} {}",
            old_task_id.unwrap_or_default(),
            old_meta.unwrap_or_default()
        );
        let db_bytes = std::fs::read(&env.db_path).unwrap_or_default();
        let wal_path = PathBuf::from(format!("{}-wal", env.db_path.display()));
        let wal_bytes = std::fs::read(&wal_path).unwrap_or_default();

        for (label, bytes) in [
            ("old snapshot cols", snapshot_joined.as_bytes()),
            ("sqlite db", db_bytes.as_slice()),
            ("sqlite wal", wal_bytes.as_slice()),
        ] {
            for forbidden in [
                sentinel_key,
                upstream_host.as_str(),
                "upstream.invalid",
                "http://",
                "HTTP://",
                "https://",
                "upstream-model-wal",
            ] {
                assert!(
                    !contains_bytes(bytes, forbidden.as_bytes()),
                    "live reader {label} leaked {forbidden}"
                );
            }
        }

        queued_snapshot.execute_batch("COMMIT").unwrap();
        reader.execute_batch("COMMIT").unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn s2_v5_v8_single_flight_cancel_race_and_epoch_switch_never_write_stale_files() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let (root, env) = temp_runtime_env();
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;
        let (png_bytes, _) = test_png_with_metadata("race");

        let state = setup_managed_state_with_models(
            &mut cp_server,
            json!([{
                "public_model_id": "studio-race",
                "display_name": "Studio Race",
                "capability": "image",
                "sort_order": 1,
                "route": {
                    "revision": "rev-r1",
                    "adapter_type": "openai_image_async",
                    "base_url": format!("{}/v1", upstream.url()),
                    "auth_type": "bearer",
                    "api_key": "test-key-SENTINEL-race",
                    "upstream_model_id": "upstream-model-race",
                    "extra_headers": {},
                    "request_profile": {}
                }
            }]),
        )
        .await;

        let out_dir = env
            .resolve_output_dir(&OutputScope::Project {
                project_id: "proj-race".to_string(),
            })
            .unwrap();

        // 1. V8 single-flight: two concurrent get calls hit poll once, download once, write 1 file, return same path
        let sub1 = upstream
            .mock("POST", "/v1/images/generations")
            .with_status(202)
            .with_body(r#"{"task_id":"task-sf","status":"running"}"#)
            .expect(1)
            .create_async()
            .await;
        let poll_hits = Arc::new(AtomicUsize::new(0));
        let ph = poll_hits.clone();
        let poll1 = upstream
            .mock("GET", "/v1/images/task-sf")
            .with_chunked_body(move |w| {
                ph.fetch_add(1, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(120));
                w.write_all(br#"{"status":"completed","data":[{"url":"/assets/sf.png"}]}"#)
            })
            .expect(1)
            .create_async()
            .await;
        let dl1 = upstream
            .mock("GET", "/assets/sf.png")
            .with_status(200)
            .with_body(png_bytes.clone())
            .expect(1)
            .create_async()
            .await;

        let job_sf = submit_generate_image_job_with_env(
            env.clone(),
            None,
            &state,
            ImageJobInput {
                public_model_id: "studio-race".to_string(),
                prompt: "sf".to_string(),
                aspect_ratio: "1:1".to_string(),
                resolution: "1K".to_string(),
                reference_images: vec![],
                output_scope: OutputScope::Project {
                    project_id: "proj-race".to_string(),
                },
                transparent_background: false,
                extra_params: None,
            },
        )
        .await
        .unwrap();

        let before = std::fs::read_dir(&out_dir).unwrap().count();
        let (r1, r2) = tokio::join!(
            get_generate_image_job_with_env(env.clone(), None, &state, job_sf.clone(), false),
            get_generate_image_job_with_env(env.clone(), None, &state, job_sf.clone(), false)
        );
        let j1 = r1.unwrap();
        let j2 = r2.unwrap();
        assert_eq!(j1.status, "succeeded");
        assert_eq!(j2.status, "succeeded");
        assert_eq!(j1.local_path, j2.local_path);
        assert_eq!(std::fs::read_dir(&out_dir).unwrap().count() - before, 1);
        assert_eq!(poll_hits.load(Ordering::SeqCst), 1);
        sub1.assert_async().await;
        poll1.assert_async().await;
        dl1.assert_async().await;
        sub1.remove_async().await;
        poll1.remove_async().await;
        dl1.remove_async().await;

        // 2. V5 + S2: cancel during poll when upstream completes -> zero files written, status stays cancelled
        for (task_id, poll_body) in [
            ("task-cancel-ok", r#"{"status":"completed","data":[{"url":"/assets/cancel.png"}]}"#),
            ("task-cancel-fail", r#"{"status":"failed","error":{"message":"boom"}}"#),
        ] {
            let sub = upstream
                .mock("POST", "/v1/images/generations")
                .with_status(202)
                .with_body(json!({"task_id": task_id, "status": "running"}).to_string())
                .expect(1)
                .create_async()
                .await;
            let entered = Arc::new(AtomicUsize::new(0));
            let entered_clone = entered.clone();
            let body_owned = poll_body.to_string();
            let poll = upstream
                .mock("GET", format!("/v1/images/{task_id}").as_str())
                .with_chunked_body(move |w| {
                    entered_clone.fetch_add(1, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(150));
                    w.write_all(body_owned.as_bytes())
                })
                .expect(1)
                .create_async()
                .await;
            let no_dl = upstream
                .mock("GET", "/assets/cancel.png")
                .expect(0)
                .create_async()
                .await;

            let jid = submit_generate_image_job_with_env(
                env.clone(),
                None,
                &state,
                ImageJobInput {
                    public_model_id: "studio-race".to_string(),
                    prompt: "cancel".to_string(),
                    aspect_ratio: "1:1".to_string(),
                    resolution: "1K".to_string(),
                    reference_images: vec![],
                    output_scope: OutputScope::Project {
                        project_id: "proj-race".to_string(),
                    },
                    transparent_background: false,
                    extra_params: None,
                },
            )
            .await
            .unwrap();

            let before_cancel = std::fs::read_dir(&out_dir).unwrap().count();
            let cancel_task = async {
                while entered.load(Ordering::SeqCst) == 0 {
                    tokio::time::sleep(Duration::from_millis(2)).await;
                }
                cancel_generate_image_job_with_env(&env, jid.clone())
                    .await
                    .unwrap();
            };
            let (poll_res, _) = tokio::join!(
                get_generate_image_job_with_env(env.clone(), None, &state, jid.clone(), false),
                cancel_task
            );
            let res = poll_res.unwrap();
            assert_eq!(res.status, "cancelled", "task {task_id} must stay cancelled");
            assert_eq!(res.local_path, None);
            assert_eq!(
                get_generation_job(&env.db_path, &jid).unwrap().unwrap().status,
                "cancelled"
            );
            assert_eq!(std::fs::read_dir(&out_dir).unwrap().count(), before_cancel);
            no_dl.assert_async().await;
            sub.remove_async().await;
            poll.remove_async().await;
            no_dl.remove_async().await;
        }

        // 3. V8 + Round-3 #4: epoch change (relogin/account switch) during poll discards this result
        // without writing a file, keeps job running with retryable AuthExpired, and resumes on next poll
        let sub_ep = upstream
            .mock("POST", "/v1/images/generations")
            .with_status(202)
            .with_body(r#"{"task_id":"task-epoch","status":"running"}"#)
            .expect(1)
            .create_async()
            .await;
        let ep_entered = Arc::new(AtomicUsize::new(0));
        let ep_entered_c = ep_entered.clone();
        let poll_ep = upstream
            .mock("GET", "/v1/images/task-epoch")
            .with_chunked_body(move |w| {
                ep_entered_c.fetch_add(1, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(150));
                w.write_all(br#"{"status":"completed","data":[{"url":"/assets/ep.png"}]}"#)
            })
            .expect(1)
            .create_async()
            .await;
        let no_dl_ep = upstream
            .mock("GET", "/assets/ep.png")
            .expect(0)
            .create_async()
            .await;

        let job_ep = submit_generate_image_job_with_env(
            env.clone(),
            None,
            &state,
            ImageJobInput {
                public_model_id: "studio-race".to_string(),
                prompt: "epoch".to_string(),
                aspect_ratio: "1:1".to_string(),
                resolution: "1K".to_string(),
                reference_images: vec![],
                output_scope: OutputScope::Project {
                    project_id: "proj-race".to_string(),
                },
                transparent_background: false,
                extra_params: None,
            },
        )
        .await
        .unwrap();

        let before_ep = std::fs::read_dir(&out_dir).unwrap().count();
        let switch_task = async {
            while ep_entered.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            state.login("alice", "pass").await.unwrap();
        };
        let (ep_res, _) = tokio::join!(
            get_generate_image_job_with_env(env.clone(), None, &state, job_ep.clone(), false),
            switch_task
        );
        let ep_job = ep_res.unwrap();
        assert_eq!(ep_job.status, "running");
        assert_eq!(ep_job.local_path, None);
        assert_eq!(
            ep_job.error,
            Some(ManagedError::retryable(ManagedErrorCode::AuthExpired))
        );
        assert_eq!(
            ep_job.recovery.as_ref().and_then(|r| r.last_error.clone()),
            Some(ManagedError::retryable(ManagedErrorCode::AuthExpired))
        );
        assert_eq!(
            get_generation_job(&env.db_path, &job_ep).unwrap().unwrap().status,
            "running"
        );
        assert_eq!(std::fs::read_dir(&out_dir).unwrap().count(), before_ep);
        no_dl_ep.assert_async().await;
        sub_ep.remove_async().await;
        poll_ep.remove_async().await;
        no_dl_ep.remove_async().await;

        // Next poll with the new session (same route revision) succeeds and writes the image
        let poll_ep_retry = upstream
            .mock("GET", "/v1/images/task-epoch")
            .with_status(200)
            .with_body(r#"{"status":"completed","data":[{"url":"/assets/ep-retry.png"}]}"#)
            .expect(1)
            .create_async()
            .await;
        let dl_ep_retry = upstream
            .mock("GET", "/assets/ep-retry.png")
            .with_status(200)
            .with_body(png_bytes.clone())
            .expect(1)
            .create_async()
            .await;
        let resumed =
            get_generate_image_job_with_env(env.clone(), None, &state, job_ep.clone(), false)
                .await
                .unwrap();
        assert_eq!(resumed.status, "succeeded");
        assert!(Path::new(resumed.local_path.as_ref().unwrap()).is_file());
        assert_eq!(std::fs::read_dir(&out_dir).unwrap().count(), before_ep + 1);
        poll_ep_retry.assert_async().await;
        dl_ep_retry.assert_async().await;

        let _ = std::fs::remove_dir_all(&root);
    }
}
