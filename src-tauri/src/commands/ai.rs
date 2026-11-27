use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::Client;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};
use tokio::sync::RwLock;
use tracing::info;
use uuid::Uuid;

use crate::ai::error::AIError;
use crate::ai::generation_recovery::{
    clear_poll_recovery, schedule_transient_poll_retry, PollRecovery,
};
use crate::ai::providers::build_default_providers;
use crate::ai::{
    GenerateRequest, ProviderRegistry, ProviderTaskHandle, ProviderTaskPollResult,
    ProviderTaskSubmission, VideoContentInput,
};

static REGISTRY: std::sync::OnceLock<ProviderRegistry> = std::sync::OnceLock::new();
static ACTIVE_NON_RESUMABLE_JOB_IDS: std::sync::OnceLock<Arc<RwLock<HashSet<String>>>> =
    std::sync::OnceLock::new();

fn get_registry() -> &'static ProviderRegistry {
    REGISTRY.get_or_init(|| {
        let mut registry = ProviderRegistry::new();
        for provider in build_default_providers() {
            registry.register_provider(provider);
        }
        registry
    })
}

fn active_non_resumable_job_ids() -> &'static Arc<RwLock<HashSet<String>>> {
    ACTIVE_NON_RESUMABLE_JOB_IDS.get_or_init(|| Arc::new(RwLock::new(HashSet::new())))
}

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
    /// Draft task ID - when set, generates final video from this draft
    #[serde(rename = "draftTaskId", default)]
    pub draft_task_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct GenerationJobStatusDto {
    pub job_id: String,
    pub status: String,
    pub result: Option<String>,
    pub error: Option<String>,
    pub seed: Option<i64>,
    /// External task ID from the provider (e.g., volcvideo task ID like "cgt-xxx")
    /// Used for draft video final generation
    pub external_task_id: Option<String>,
    pub recovery: Option<GenerationJobRecoveryDto>,
}

#[derive(Debug, Serialize)]
pub struct GenerationJobRecoveryDto {
    pub retry_count: u32,
    pub next_retry_at: Option<i64>,
    pub requires_manual_requery: bool,
    pub last_error: Option<String>,
}

#[derive(Debug)]
struct GenerationJobRecord {
    job_id: String,
    provider_id: String,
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

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn resolve_db_path(app: &AppHandle) -> Result<PathBuf, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {}", e))?;

    std::fs::create_dir_all(&app_data_dir)
        .map_err(|e| format!("Failed to create app data dir: {}", e))?;

    Ok(app_data_dir.join("projects.db"))
}

fn ensure_generation_jobs_table(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS ai_generation_jobs (
          job_id TEXT PRIMARY KEY,
          provider_id TEXT NOT NULL,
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

#[cfg(test)]
mod generation_job_recovery_storage_tests {
    use rusqlite::Connection;

    use super::ensure_generation_jobs_table;

    #[test]
    fn upgrades_existing_job_table_with_poll_recovery_columns() {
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

        assert!(column_names.contains(&"poll_retry_count".to_string()));
        assert!(column_names.contains(&"next_poll_at".to_string()));
        assert!(column_names.contains(&"recovery_requires_manual_requery".to_string()));
        assert!(column_names.contains(&"recovery_error".to_string()));
    }
}

fn open_db(app: &AppHandle) -> Result<Connection, String> {
    let db_path = resolve_db_path(app)?;
    let conn = Connection::open(db_path).map_err(|e| format!("Failed to open SQLite DB: {}", e))?;

    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|e| format!("Failed to set journal_mode=WAL: {}", e))?;
    conn.pragma_update(None, "synchronous", "NORMAL")
        .map_err(|e| format!("Failed to set synchronous=NORMAL: {}", e))?;
    conn.pragma_update(None, "temp_store", "MEMORY")
        .map_err(|e| format!("Failed to set temp_store=MEMORY: {}", e))?;
    conn.busy_timeout(Duration::from_millis(3000))
        .map_err(|e| format!("Failed to set busy timeout: {}", e))?;

    ensure_generation_jobs_table(&conn)?;
    Ok(conn)
}

fn insert_generation_job(
    app: &AppHandle,
    job_id: &str,
    provider_id: &str,
    status: &str,
    resumable: bool,
    external_task_id: Option<&str>,
    external_task_meta_json: Option<&str>,
    result: Option<&str>,
    error: Option<&str>,
) -> Result<(), String> {
    let conn = open_db(app)?;
    let now = now_ms();
    conn.execute(
        r#"
        INSERT INTO ai_generation_jobs (
          job_id,
          provider_id,
          status,
          resumable,
          external_task_id,
          external_task_meta_json,
          result,
          error,
          created_at,
          updated_at
        )
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
        "#,
        params![
            job_id,
            provider_id,
            status,
            if resumable { 1_i64 } else { 0_i64 },
            external_task_id,
            external_task_meta_json,
            result,
            error,
            now,
            now
        ],
    )
    .map_err(|e| format!("Failed to insert generation job: {}", e))?;
    Ok(())
}

fn update_generation_job(
    app: &AppHandle,
    job_id: &str,
    status: &str,
    result: Option<&str>,
    error: Option<&str>,
) -> Result<(), String> {
    let conn = open_db(app)?;
    conn.execute(
        r#"
        UPDATE ai_generation_jobs
        SET
          status = ?1,
          result = ?2,
          error = ?3,
          poll_retry_count = 0,
          next_poll_at = NULL,
          recovery_requires_manual_requery = 0,
          recovery_error = NULL,
          updated_at = ?4
        WHERE job_id = ?5
        "#,
        params![status, result, error, now_ms(), job_id],
    )
    .map_err(|e| format!("Failed to update generation job: {}", e))?;
    Ok(())
}

fn update_generation_job_with_seed(
    app: &AppHandle,
    job_id: &str,
    status: &str,
    result: Option<&str>,
    seed: Option<i64>,
) -> Result<(), String> {
    let conn = open_db(app)?;
    // Build metadata JSON with seed if provided
    let meta_json = seed.map(|s| {
        serde_json::json!({ "seed": s }).to_string()
    });
    conn.execute(
        r#"
        UPDATE ai_generation_jobs
        SET
          status = ?1,
          result = ?2,
          external_task_meta_json = ?3,
          poll_retry_count = 0,
          next_poll_at = NULL,
          recovery_requires_manual_requery = 0,
          recovery_error = NULL,
          updated_at = ?4
        WHERE job_id = ?5
        "#,
        params![status, result, meta_json, now_ms(), job_id],
    )
    .map_err(|e| format!("Failed to update generation job with seed: {}", e))?;
    Ok(())
}

fn update_generation_job_poll_recovery(
    app: &AppHandle,
    job_id: &str,
    recovery: &PollRecovery,
) -> Result<(), String> {
    let conn = open_db(app)?;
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
    .map_err(|e| format!("Failed to update generation job poll recovery: {}", e))?;
    Ok(())
}

fn clear_generation_job_poll_recovery(app: &AppHandle, job_id: &str) -> Result<(), String> {
    update_generation_job_poll_recovery(app, job_id, &clear_poll_recovery())
}

fn recover_generation_job_after_transient_poll_failure(
    app: &AppHandle,
    record: &mut GenerationJobRecord,
    task_id: &str,
    error_message: &str,
) -> Result<GenerationJobStatusDto, String> {
    let recovery = schedule_transient_poll_retry(
        task_id,
        record.poll_retry_count,
        now_ms(),
        error_message,
    );
    info!(
        "[GenerationJob] retryable poll error for job {} (attempt {}): {}",
        record.job_id, recovery.retry_count, error_message
    );
    update_generation_job_poll_recovery(app, record.job_id.as_str(), &recovery)?;
    record.poll_retry_count = recovery.retry_count;
    record.next_poll_at = recovery.next_poll_at;
    record.recovery_requires_manual_requery = recovery.requires_manual_requery;
    record.recovery_error = recovery.last_error;
    Ok(dto_from_record(record))
}

fn touch_generation_job(app: &AppHandle, job_id: &str) -> Result<(), String> {
    let conn = open_db(app)?;
    conn.execute(
        "UPDATE ai_generation_jobs SET updated_at = ?1 WHERE job_id = ?2",
        params![now_ms(), job_id],
    )
    .map_err(|e| format!("Failed to touch generation job: {}", e))?;
    Ok(())
}

fn get_generation_job(app: &AppHandle, job_id: &str) -> Result<Option<GenerationJobRecord>, String> {
    let conn = open_db(app)?;
    let mut stmt = conn
        .prepare(
            r#"
            SELECT
              job_id,
              provider_id,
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
        .map_err(|e| format!("Failed to prepare generation job query: {}", e))?;

    let result = stmt.query_row(params![job_id], |row| {
        Ok(GenerationJobRecord {
            job_id: row.get(0)?,
            provider_id: row.get(1)?,
            status: row.get(2)?,
            resumable: row.get::<_, i64>(3)? != 0,
            external_task_id: row.get(4)?,
            external_task_meta_json: row.get(5)?,
            result: row.get(6)?,
            error: row.get(7)?,
            poll_retry_count: row.get::<_, i64>(8)?.clamp(0, i64::from(u32::MAX)) as u32,
            next_poll_at: row.get(9)?,
            recovery_requires_manual_requery: row.get::<_, i64>(10)? != 0,
            recovery_error: row.get(11)?,
        })
    });

    match result {
        Ok(record) => Ok(Some(record)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(error) => Err(format!("Failed to load generation job: {}", error)),
    }
}

fn dto_from_record(record: &GenerationJobRecord) -> GenerationJobStatusDto {
    // Extract seed from external_task_meta_json if present
    let seed = record
        .external_task_meta_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
        .and_then(|val| val.get("seed").and_then(|v| v.as_i64()));
    GenerationJobStatusDto {
        job_id: record.job_id.clone(),
        status: record.status.clone(),
        result: record.result.clone(),
        error: record.error.clone(),
        seed,
        external_task_id: record.external_task_id.clone(),
        recovery: (record.poll_retry_count > 0
            || record.next_poll_at.is_some()
            || record.recovery_requires_manual_requery
            || record.recovery_error.is_some())
        .then(|| GenerationJobRecoveryDto {
            retry_count: record.poll_retry_count,
            next_retry_at: record.next_poll_at,
            requires_manual_requery: record.recovery_requires_manual_requery,
            last_error: record.recovery_error.clone(),
        }),
    }
}

#[cfg(test)]
mod generation_job_recovery_dto_tests {
    use super::{dto_from_record, GenerationJobRecord};

    #[test]
    fn exposes_network_poll_recovery_without_marking_the_job_failed() {
        let dto = dto_from_record(&GenerationJobRecord {
            job_id: "local-job-id".to_string(),
            provider_id: "ai-media".to_string(),
            status: "running".to_string(),
            resumable: true,
            external_task_id: Some("imgtask_795e3255-352c-420d-9785-91e167b416a3".to_string()),
            external_task_meta_json: None,
            result: None,
            error: None,
            poll_retry_count: 1,
            next_poll_at: Some(2_000),
            recovery_requires_manual_requery: false,
            recovery_error: Some("Network error: error sending request".to_string()),
        });

        assert_eq!(dto.status, "running");
        let recovery = dto.recovery.expect("retryable jobs expose recovery state");
        assert_eq!(recovery.retry_count, 1);
        assert_eq!(recovery.next_retry_at, Some(2_000));
        assert!(!recovery.requires_manual_requery);
        assert_eq!(
            recovery.last_error.as_deref(),
            Some("Network error: error sending request")
        );
    }
}

#[tauri::command]
pub async fn set_api_key(provider: String, api_key: String) -> Result<(), String> {
    info!("Setting API key for provider: {}", provider);

    let registry = get_registry();
    let resolved_provider = registry
        .get_provider(provider.as_str())
        .ok_or_else(|| format!("Unknown provider: {}", provider))?;

    resolved_provider
        .set_api_key(api_key)
        .await
        .map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize)]
pub struct DiscoverImageModelsRequest {
    pub provider_id: String,
    pub base_url: String,
    pub api_key: String,
    #[serde(default)]
    pub protocol: CustomImageProtocol,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum CustomImageProtocol {
    #[serde(rename = "openai-images")]
    OpenAiImages,
    #[serde(rename = "chaomo-images")]
    ChaomoImages,
    #[serde(rename = "fhl-images", alias = "fhl")]
    FhlImages,
    GeminiNative,
}

impl Default for CustomImageProtocol {
    fn default() -> Self {
        Self::OpenAiImages
    }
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

fn resolve_models_endpoint(base_url: &str) -> Result<String, String> {
    let normalized = base_url.trim();
    if normalized.is_empty() {
        return Err("请填写 Base URL".to_string());
    }

    let mut url = reqwest::Url::parse(normalized)
        .map_err(|error| format!("Base URL 无效: {error}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Base URL 仅支持 HTTP(S)".to_string());
    }

    let base_path = url.path().trim_end_matches('/');
    let endpoint_path = if base_path.ends_with("/models") {
        base_path.to_string()
    } else if base_path.is_empty() {
        "/v1/models".to_string()
    } else {
        format!("{base_path}/models")
    };

    url.set_path(&endpoint_path);
    Ok(url.to_string())
}

fn resolve_gemini_models_endpoint(base_url: &str) -> Result<String, String> {
    let normalized = base_url.trim();
    if normalized.is_empty() {
        return Err("请填写 Base URL".to_string());
    }

    let mut url = reqwest::Url::parse(normalized)
        .map_err(|error| format!("Base URL 无效: {error}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Base URL 仅支持 HTTP(S)".to_string());
    }

    let base_path = url.path().trim_end_matches('/');
    let endpoint_path = if base_path.ends_with("/models") {
        base_path.to_string()
    } else if base_path.is_empty() {
        "/v1beta/models".to_string()
    } else {
        format!("{base_path}/models")
    };

    url.set_path(&endpoint_path);
    Ok(url.to_string())
}

fn resolve_gemini_compatible_models_endpoint(base_url: &str) -> Result<String, String> {
    let normalized = base_url.trim();
    if normalized.is_empty() {
        return Err("请填写 Base URL".to_string());
    }

    let mut url = reqwest::Url::parse(normalized)
        .map_err(|error| format!("Base URL 无效: {error}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Base URL 仅支持 HTTP(S)".to_string());
    }

    let base_path = url.path().trim_end_matches('/');
    let native_api_path = base_path.strip_suffix("/models").unwrap_or(base_path);
    let gateway_root = native_api_path
        .strip_suffix("/v1beta")
        .unwrap_or(native_api_path);
    let endpoint_path = if gateway_root.is_empty() {
        "/v1/models".to_string()
    } else {
        format!("{gateway_root}/v1/models")
    };

    url.set_path(&endpoint_path);
    url.set_query(None);
    url.set_fragment(None);
    Ok(url.to_string())
}

#[cfg(test)]
mod text_api_endpoint_tests {
    use serde_json::json;

    use super::{
        resolve_gemini_models_endpoint, resolve_models_endpoint, CustomImageProtocol,
        DiscoverImageModelsRequest,
    };

    #[test]
    fn resolves_models_from_standard_openai_versioned_base_url() {
        assert_eq!(
            resolve_models_endpoint("https://gateway.example/openai/v1/").unwrap(),
            "https://gateway.example/openai/v1/models"
        );
    }

    #[test]
    fn accepts_full_models_endpoint() {
        assert_eq!(
            resolve_models_endpoint("https://gateway.example/openai/v1/models").unwrap(),
            "https://gateway.example/openai/v1/models"
        );
    }

    #[test]
    fn adds_openai_v1_models_path_to_origin_only_url() {
        assert_eq!(
            resolve_models_endpoint("https://gateway.example").unwrap(),
            "https://gateway.example/v1/models"
        );
    }

    #[test]
    fn rejects_non_http_models_base_url() {
        assert_eq!(
            resolve_models_endpoint("file:///tmp/models").unwrap_err(),
            "Base URL 仅支持 HTTP(S)"
        );
    }

    #[test]
    fn resolves_models_from_gemini_native_base_url() {
        assert_eq!(
            resolve_gemini_models_endpoint("https://gateway.example/v1beta/").unwrap(),
            "https://gateway.example/v1beta/models"
        );
    }

    #[test]
    fn adds_gemini_v1beta_models_path_to_origin_only_url() {
        assert_eq!(
            resolve_gemini_models_endpoint("https://gateway.example").unwrap(),
            "https://gateway.example/v1beta/models"
        );
    }

    #[test]
    fn accepts_frontend_custom_image_protocol_values() {
        let openai_request: DiscoverImageModelsRequest = serde_json::from_value(json!({
            "provider_id": "custom-openai:gateway",
            "base_url": "https://gateway.example/v1",
            "api_key": "test-key",
            "protocol": "openai-images"
        }))
        .unwrap();
        let gemini_request: DiscoverImageModelsRequest = serde_json::from_value(json!({
            "provider_id": "custom-openai:gateway",
            "base_url": "https://gateway.example/v1beta",
            "api_key": "test-key",
            "protocol": "gemini-native"
        }))
        .unwrap();
        let fhl_request: DiscoverImageModelsRequest = serde_json::from_value(json!({
            "provider_id": "custom-openai:fhl",
            "base_url": "https://www.fhl.mom",
            "api_key": "test-key",
            "protocol": "fhl-images"
        }))
        .unwrap();
        let chaomo_request: DiscoverImageModelsRequest = serde_json::from_value(json!({
            "provider_id": "custom-openai:chaomo",
            "base_url": "https://zntcode.net/v1",
            "api_key": "test-key",
            "protocol": "chaomo-images"
        }))
        .unwrap();

        assert_eq!(openai_request.protocol, CustomImageProtocol::OpenAiImages);
        assert_eq!(gemini_request.protocol, CustomImageProtocol::GeminiNative);
        assert_eq!(fhl_request.protocol, CustomImageProtocol::FhlImages);
        assert_eq!(chaomo_request.protocol, CustomImageProtocol::ChaomoImages);
    }
}

fn model_list_from_response(payload: &Value) -> Vec<DiscoveredImageModelDto> {
    let models = payload
        .get("data")
        .or_else(|| payload.get("models"))
        .and_then(Value::as_array)
        .or_else(|| payload.as_array());
    let Some(models) = models else {
        return Vec::new();
    };

    let mut unique_models = HashSet::new();
    models
        .iter()
        .filter_map(|entry| {
            let id = entry
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    entry.as_object().and_then(|record| {
                        ["id", "model", "name"]
                            .iter()
                            .find_map(|key| record.get(*key).and_then(Value::as_str))
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                            .map(str::to_string)
                    })
                })?;

            if !unique_models.insert(id.clone()) {
                return None;
            }

            let label = entry.as_object().and_then(|record| {
                ["display_name", "displayName", "label", "name"]
                    .iter()
                    .find_map(|key| record.get(*key).and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|value| !value.is_empty() && *value != id)
                    .map(str::to_string)
            });

            Some(DiscoveredImageModelDto { id, label })
        })
        .collect()
}

fn normalize_gemini_model_resource_id(value: &str) -> Option<String> {
    let normalized = value
        .trim()
        .strip_prefix("models/")
        .unwrap_or(value.trim())
        .trim();
    (!normalized.is_empty()).then(|| normalized.to_string())
}

fn gemini_model_list_from_response(payload: &Value) -> Vec<DiscoveredImageModelDto> {
    let Some(models) = payload.get("models").and_then(Value::as_array) else {
        return Vec::new();
    };

    let mut unique_models = HashSet::new();
    models
        .iter()
        .filter_map(|entry| {
            let record = entry.as_object()?;
            let supports_generate_content = record
                .get("supportedGenerationMethods")
                .or_else(|| record.get("supported_generation_methods"))
                .and_then(Value::as_array)
                .map(|methods| {
                    methods
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|method| method.trim() == "generateContent")
                })
                .unwrap_or(true);
            if !supports_generate_content {
                return None;
            }

            let id = ["name", "id", "model"]
                .iter()
                .find_map(|key| record.get(*key).and_then(Value::as_str))
                .and_then(normalize_gemini_model_resource_id)?;
            if !unique_models.insert(id.clone()) {
                return None;
            }

            let label = ["displayName", "display_name", "label", "name"]
                .iter()
                .find_map(|key| record.get(*key).and_then(Value::as_str))
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .filter(|value| {
                    normalize_gemini_model_resource_id(value).as_deref() != Some(id.as_str())
                });

            Some(DiscoveredImageModelDto { id, label })
        })
        .collect()
}

fn gemini_discovery_model_list_from_response(payload: &Value) -> Vec<DiscoveredImageModelDto> {
    if payload.get("models").and_then(Value::as_array).is_some() {
        gemini_model_list_from_response(payload)
    } else {
        model_list_from_response(payload)
    }
}

fn model_list_error_message(payload: &Value, status: reqwest::StatusCode) -> String {
    payload
        .get("error")
        .and_then(|error| {
            error
                .as_str()
                .map(str::to_string)
                .or_else(|| error.get("message").and_then(Value::as_str).map(str::to_string))
        })
        .unwrap_or_else(|| format!("HTTP {status}"))
}

async fn fetch_openai_compatible_models(
    base_url: &str,
    api_key: &str,
) -> Result<Vec<DiscoveredImageModelDto>, String> {
    if api_key.trim().is_empty() {
        return Err("请填写 API Key".to_string());
    }

    let endpoint = resolve_models_endpoint(base_url)?;
    let response = Client::new()
        .get(&endpoint)
        .bearer_auth(api_key.trim())
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|error| format!("获取模型列表失败：{error}"))?;
    let status = response.status();
    let payload = response
        .json::<Value>()
        .await
        .map_err(|error| format!("模型列表返回的数据无法解析：{error}"))?;

    if !status.is_success() {
        return Err(format!(
            "获取模型列表失败：{}",
            model_list_error_message(&payload, status)
        ));
    }

    Ok(model_list_from_response(&payload))
}

async fn fetch_gemini_native_models(
    base_url: &str,
    api_key: &str,
) -> Result<Vec<DiscoveredImageModelDto>, String> {
    if api_key.trim().is_empty() {
        return Err("请填写 API Key".to_string());
    }

    let client = Client::new();
    let endpoint = resolve_gemini_models_endpoint(base_url)?;
    let response = client
        .get(&endpoint)
        .header("x-goog-api-key", api_key.trim())
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|error| format!("获取模型列表失败：{error}"))?;
    let status = response.status();
    let payload = response
        .json::<Value>()
        .await
        .map_err(|error| format!("模型列表返回的数据无法解析：{error}"))?;

    if status.is_success() {
        return Ok(gemini_discovery_model_list_from_response(&payload));
    }

    if status != reqwest::StatusCode::NOT_FOUND {
        return Err(format!(
            "获取模型列表失败：{}",
            model_list_error_message(&payload, status)
        ));
    }

    let fallback_endpoint = resolve_gemini_compatible_models_endpoint(base_url)?;
    let fallback_response = client
        .get(&fallback_endpoint)
        .header("x-goog-api-key", api_key.trim())
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|error| format!("获取模型列表失败：{error}"))?;
    let fallback_status = fallback_response.status();
    let fallback_payload = fallback_response
        .json::<Value>()
        .await
        .map_err(|error| format!("模型列表返回的数据无法解析：{error}"))?;

    if !fallback_status.is_success() {
        return Err(format!(
            "获取模型列表失败：{}",
            model_list_error_message(&fallback_payload, fallback_status)
        ));
    }

    Ok(gemini_discovery_model_list_from_response(&fallback_payload))
}

#[cfg(test)]
mod image_model_discovery_tests {
    use super::{
        fetch_gemini_native_models, gemini_model_list_from_response, model_list_from_response,
    };
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    #[test]
    fn openai_model_list_includes_all_chaomo_image_25_models() {
        let models = model_list_from_response(&json!({
            "object": "list",
            "data": [
                { "id": "gpt-image-2.5-flare-1K-Hight", "display_name": "Flare 1K" },
                { "id": "gpt-image-2.5-flare-2K-Hight", "display_name": "Flare 2K" },
                { "id": "gpt-image-2.5-flare-4K-Hight", "display_name": "Flare 4K" },
                { "id": "gpt-image-2.5-sunburst-1K-Hight", "display_name": "Sunburst 1K" },
                { "id": "gpt-image-2.5-sunburst-2K-Hight", "display_name": "Sunburst 2K" },
                { "id": "gpt-image-2.5-sunburst-4K-Hight", "display_name": "Sunburst 4K" }
            ]
        }));

        assert_eq!(models.len(), 6);
        assert_eq!(models[0].id, "gpt-image-2.5-flare-1K-Hight");
        assert_eq!(models[0].label.as_deref(), Some("Flare 1K"));
        assert_eq!(models[5].id, "gpt-image-2.5-sunburst-4K-Hight");
    }

    async fn read_http_request(socket: &mut TcpStream) -> Vec<u8> {
        let mut request_bytes = Vec::new();
        let mut buffer = [0_u8; 4096];
        loop {
            let bytes_read = socket.read(&mut buffer).await.unwrap();
            assert!(bytes_read > 0, "connection closed before request headers");
            request_bytes.extend_from_slice(&buffer[..bytes_read]);
            if request_bytes.windows(4).any(|window| window == b"\r\n\r\n") {
                return request_bytes;
            }
        }
    }

    async fn write_json_response(socket: &mut TcpStream, status: &str, body: &str) {
        socket
            .write_all(
                format!(
                    "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    body.len(),
                    body
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    }

    #[test]
    fn gemini_model_list_normalizes_resources_and_filters_unsupported_models() {
        let models = gemini_model_list_from_response(&json!({
            "models": [
                {
                    "name": "models/gemini-3-pro-image-preview",
                    "displayName": "Gemini 3 Pro Image Preview",
                    "supportedGenerationMethods": ["generateContent"]
                },
                {
                    "name": "models/text-embedding-004",
                    "supportedGenerationMethods": ["embedContent"]
                },
                {
                    "name": "models/gemini-3-pro-image-preview",
                    "supportedGenerationMethods": ["generateContent"]
                }
            ]
        }));

        let models = models
            .into_iter()
            .map(|model| (model.id, model.label))
            .collect::<Vec<_>>();
        assert_eq!(
            models,
            vec![(
                "gemini-3-pro-image-preview".to_string(),
                Some("Gemini 3 Pro Image Preview".to_string())
            )]
        );
    }

    #[tokio::test]
    async fn gemini_model_discovery_uses_native_endpoint_and_header() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request_bytes = Vec::new();
            let mut buffer = [0_u8; 4096];
            loop {
                let bytes_read = socket.read(&mut buffer).await.unwrap();
                assert!(bytes_read > 0, "connection closed before request headers");
                request_bytes.extend_from_slice(&buffer[..bytes_read]);
                if request_bytes.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }

            let response = r#"{"models":[{"name":"models/gemini-3-pro-image-preview","supportedGenerationMethods":["generateContent"]}]}"#;
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        response.len(),
                        response
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            request_bytes
        });

        let base_url = format!("http://{address}/v1beta");
        let models = fetch_gemini_native_models(&base_url, "test-key")
            .await
            .unwrap();

        assert_eq!(models[0].id, "gemini-3-pro-image-preview");
        let request_bytes = server.await.unwrap();
        let request = String::from_utf8_lossy(&request_bytes);
        let normalized_headers = request.to_ascii_lowercase();
        assert!(request.starts_with("GET /v1beta/models HTTP/1.1"));
        assert!(normalized_headers.contains("x-goog-api-key: test-key"));
        assert!(!normalized_headers.contains("authorization:"));
    }

    #[tokio::test]
    async fn gemini_model_discovery_falls_back_to_compatible_catalog_after_native_404() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut native_socket, _) = listener.accept().await.unwrap();
            let native_request = read_http_request(&mut native_socket).await;
            write_json_response(
                &mut native_socket,
                "404 Not Found",
                r#"{"error":{"message":"native catalog unavailable"}}"#,
            )
            .await;
            drop(native_socket);

            let (mut compatible_socket, _) = listener.accept().await.unwrap();
            let compatible_request = read_http_request(&mut compatible_socket).await;
            write_json_response(
                &mut compatible_socket,
                "200 OK",
                r#"{"data":[{"id":"gemini-3-pro-image-preview"}]}"#,
            )
            .await;

            (native_request, compatible_request)
        });

        let base_url = format!("http://{address}/v1beta");
        let models = fetch_gemini_native_models(&base_url, "test-key")
            .await
            .unwrap();

        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gemini-3-pro-image-preview");
        let (native_request, compatible_request) = server.await.unwrap();
        let native_request = String::from_utf8_lossy(&native_request);
        let compatible_request = String::from_utf8_lossy(&compatible_request);
        let native_headers = native_request.to_ascii_lowercase();
        let compatible_headers = compatible_request.to_ascii_lowercase();
        assert!(native_request.starts_with("GET /v1beta/models HTTP/1.1"));
        assert!(compatible_request.starts_with("GET /v1/models HTTP/1.1"));
        assert!(native_headers.contains("x-goog-api-key: test-key"));
        assert!(compatible_headers.contains("x-goog-api-key: test-key"));
        assert!(!native_headers.contains("authorization:"));
        assert!(!compatible_headers.contains("authorization:"));
    }
}

#[tauri::command]
pub async fn discover_image_models(
    request: DiscoverImageModelsRequest,
) -> Result<Vec<DiscoveredImageModelDto>, String> {
    let is_custom_openai_provider = request
        .provider_id
        .strip_prefix("custom-openai:")
        .is_some_and(|suffix| !suffix.trim().is_empty());
    if request.provider_id != "ai-media"
        && request.provider_id != "chaomo"
        && !is_custom_openai_provider
    {
        return Err("不支持该生图 Provider 的模型发现".to_string());
    }

    if !is_custom_openai_provider && request.protocol == CustomImageProtocol::GeminiNative {
        return Err("Gemini Native 协议仅支持自定义图片 Provider".to_string());
    }
    if !is_custom_openai_provider && request.protocol == CustomImageProtocol::FhlImages {
        return Err("FHL Images 协议仅支持自定义图片 Provider".to_string());
    }

    let use_gemini_native = is_custom_openai_provider
        && request.protocol == CustomImageProtocol::GeminiNative;
    let endpoint = if use_gemini_native {
        resolve_gemini_models_endpoint(&request.base_url)?
    } else {
        resolve_models_endpoint(&request.base_url)?
    };
    info!(
        "Discovering image models for provider {} with protocol {:?} at {}",
        request.provider_id, request.protocol, endpoint
    );
    if use_gemini_native {
        fetch_gemini_native_models(&request.base_url, &request.api_key).await
    } else {
        fetch_openai_compatible_models(&request.base_url, &request.api_key).await
    }
}

#[tauri::command]
pub async fn discover_text_models(
    request: DiscoverTextModelsRequest,
) -> Result<Vec<DiscoveredImageModelDto>, String> {
    let endpoint = resolve_models_endpoint(&request.base_url)?;
    info!("Discovering text models at {}", endpoint);
    fetch_openai_compatible_models(&request.base_url, &request.api_key).await
}

#[tauri::command]
pub async fn submit_generate_image_job(
    app: AppHandle,
    request: GenerateRequestDto,
) -> Result<String, String> {
    info!("[submit_generate_image_job] COMMAND INVOKED - model: {}", request.model);
    info!("[Job Request] model: {}, size: {}, aspect_ratio: {}, refs: {:?}",
        request.model,
        request.size,
        request.aspect_ratio,
        request.reference_images);

    let registry = get_registry();
    let provider = if let Some(provider_id) = request.provider_id.as_deref() {
        registry
            .get_provider(provider_id)
            .cloned()
            .ok_or_else(|| format!("Provider not found: {}", provider_id))?
    } else {
        registry
            .resolve_provider_for_model(&request.model)
            .or_else(|| registry.get_default_provider())
            .cloned()
            .ok_or_else(|| "Provider not found".to_string())?
    };

    let req = GenerateRequest {
        prompt: request.prompt,
        model: request.model,
        provider_id: request.provider_id,
        size: request.size,
        aspect_ratio: request.aspect_ratio,
        reference_images: request.reference_images,
        video_content: request.video_content,
        extra_params: request.extra_params,
        provider_config: request.provider_config,
        draft_task_id: request.draft_task_id,
    };

    info!("[Job Request Full] prompt: {}, reference_images: {:?}",
        req.prompt, req.reference_images);

    let job_id = Uuid::new_v4().to_string();
    let provider_id = provider.name().to_string();

    if provider.supports_task_resume() {
        match provider.submit_task(req).await.map_err(|e| e.to_string())? {
            ProviderTaskSubmission::Succeeded(image_source) => {
                insert_generation_job(
                    &app,
                    job_id.as_str(),
                    provider_id.as_str(),
                    "succeeded",
                    true,
                    None,
                    None,
                    Some(image_source.as_str()),
                    None,
                )?;
            }
            ProviderTaskSubmission::Queued(handle) => {
                let meta_json = handle
                    .metadata
                    .as_ref()
                    .and_then(|value| serde_json::to_string(value).ok());
                insert_generation_job(
                    &app,
                    job_id.as_str(),
                    provider_id.as_str(),
                    "running",
                    true,
                    Some(handle.task_id.as_str()),
                    meta_json.as_deref(),
                    None,
                    None,
                )?;
            }
        }
        return Ok(job_id);
    }

    insert_generation_job(
        &app,
        job_id.as_str(),
        provider_id.as_str(),
        "running",
        false,
        None,
        None,
        None,
        None,
    )?;
    {
        let mut active_set = active_non_resumable_job_ids().write().await;
        active_set.insert(job_id.clone());
    }

    let app_handle = app.clone();
    let spawned_job_id = job_id.clone();
    let spawned_provider = provider.clone();
    tauri::async_runtime::spawn(async move {
        let result = spawned_provider.generate(req).await;
        let update_result = match result {
            Ok(image_source) => update_generation_job(
                &app_handle,
                spawned_job_id.as_str(),
                "succeeded",
                Some(image_source.as_str()),
                None,
            ),
            Err(error) => {
                let message = error.to_string();
                update_generation_job(
                    &app_handle,
                    spawned_job_id.as_str(),
                    "failed",
                    None,
                    Some(message.as_str()),
                )
            }
        };
        if let Err(error) = update_result {
            info!("Failed to update non-resumable generation job: {}", error);
        }
        let mut active_set = active_non_resumable_job_ids().write().await;
        active_set.remove(spawned_job_id.as_str());
    });

    Ok(job_id)
}

#[tauri::command]
pub async fn cancel_generate_image_job(
    app: AppHandle,
    job_id: String,
) -> Result<(), String> {
    info!("[cancel_generate_image_job] called with job_id: {}", job_id);

    let maybe_record = get_generation_job(&app, job_id.as_str())?;
    let Some(record) = maybe_record else {
        info!("[cancel_generate_image_job] job not found in DB: {}", job_id);
        return Err("Job not found".to_string());
    };

    info!("[cancel_generate_image_job] found job: id={}, provider={}, status={}, external_task_id={:?}",
        record.job_id, record.provider_id, record.status, record.external_task_id);

    // Only allow cancelling non-terminal jobs
    if record.status == "succeeded" || record.status == "failed" || record.status == "cancelled" {
        return Err(format!("Job already in terminal state: {}", record.status));
    }

    // If the job has an external task ID and is for volcvideo, try to cancel via API
    // Note: Full API cancellation requires access to settings which is handled by frontend
    if let Some(external_task_id) = &record.external_task_id {
        if record.provider_id == "volcvideo" {
            info!("[cancel_generate_image_job] volcvideo task {} - frontend should call cancel API", external_task_id);
        }
    }

    // Update job status to cancelled
    update_generation_job(
        &app,
        job_id.as_str(),
        "cancelled",
        None,
        Some("Cancelled by user"),
    )?;

    // Remove from active jobs if present
    {
        let mut active_set = active_non_resumable_job_ids().write().await;
        active_set.remove(job_id.as_str());
    }

    info!("[cancel_generate_image_job] job {} cancelled successfully", job_id);
    Ok(())
}

#[tauri::command]
pub async fn cancel_video_generation_task(
    api_key: String,
    base_url: String,
    task_id: String,
) -> Result<(), String> {
    info!("[cancel_video_generation_task] cancelling task: {}", task_id);

    use crate::ai::providers::volcvideo::cancel_volcvideo_task;

    cancel_volcvideo_task(&api_key, &base_url, &task_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_generate_image_job(
    app: AppHandle,
    job_id: String,
    provider_config: Option<HashMap<String, Value>>,
) -> Result<GenerationJobStatusDto, String> {
    get_generate_image_job_inner(app, job_id, provider_config, false).await
}

#[tauri::command]
pub async fn retry_generate_image_job(
    app: AppHandle,
    job_id: String,
    provider_config: Option<HashMap<String, Value>>,
) -> Result<GenerationJobStatusDto, String> {
    let maybe_record = get_generation_job(&app, job_id.as_str())?;
    let Some(record) = maybe_record else {
        return Ok(GenerationJobStatusDto {
            job_id,
            status: "not_found".to_string(),
            result: None,
            error: Some("job not found".to_string()),
            seed: None,
            external_task_id: None,
            recovery: None,
        });
    };

    if !record.resumable {
        return Err("This generation job does not support task re-query".to_string());
    }
    if record.status == "succeeded" || record.status == "failed" || record.status == "cancelled" {
        return Ok(dto_from_record(&record));
    }
    if !record.recovery_requires_manual_requery {
        return Ok(dto_from_record(&record));
    }

    get_generate_image_job_inner(app, job_id, provider_config, true).await
}

async fn get_generate_image_job_inner(
    app: AppHandle,
    job_id: String,
    provider_config: Option<HashMap<String, Value>>,
    force_poll_after_manual_requery: bool,
) -> Result<GenerationJobStatusDto, String> {
    info!("[get_generate_image_job] called with job_id: {}", job_id);
    let maybe_record = get_generation_job(&app, job_id.as_str())?;
    let Some(mut record) = maybe_record else {
        info!("[get_generate_image_job] job not found in DB: {}", job_id);
        return Ok(GenerationJobStatusDto {
            job_id,
            status: "not_found".to_string(),
            result: None,
            error: Some("job not found".to_string()),
            seed: None,
            external_task_id: None,
            recovery: None,
        });
    };

    info!("[get_generate_image_job] found job: id={}, provider={}, status={}, external_task_id={:?}",
        record.job_id, record.provider_id, record.status, record.external_task_id);

    if record.status == "succeeded" || record.status == "failed" {
        info!("[get_generate_image_job] job {} already terminal, returning: {}", job_id, record.status);
        return Ok(dto_from_record(&record));
    }

    if !record.resumable {
        let is_active = {
            let active_set = active_non_resumable_job_ids().read().await;
            active_set.contains(record.job_id.as_str())
        };
        if is_active {
            let _ = touch_generation_job(&app, record.job_id.as_str());
            return Ok(dto_from_record(&record));
        }

        let interrupted_message = "job interrupted by app restart".to_string();
        update_generation_job(
            &app,
            record.job_id.as_str(),
            "failed",
            None,
            Some(interrupted_message.as_str()),
        )?;
        record.status = "failed".to_string();
        record.error = Some(interrupted_message);
        return Ok(dto_from_record(&record));
    }

    let provider = get_registry()
        .get_provider(record.provider_id.as_str())
        .cloned()
        .ok_or_else(|| format!("Provider not found for job: {}", record.provider_id))?;

    let Some(task_id) = record.external_task_id.clone() else {
        let message = "missing external task id".to_string();
        update_generation_job(
            &app,
            record.job_id.as_str(),
            "failed",
            None,
            Some(message.as_str()),
        )?;
        record.status = "failed".to_string();
        record.error = Some(message);
        return Ok(dto_from_record(&record));
    };

    if record.recovery_requires_manual_requery && !force_poll_after_manual_requery {
        info!(
            "[GenerationJob] waiting for manual task re-query: job={}, retries={}",
            job_id, record.poll_retry_count
        );
        return Ok(dto_from_record(&record));
    }
    if record.next_poll_at.is_some_and(|next_poll_at| next_poll_at > now_ms()) {
        return Ok(dto_from_record(&record));
    }

    let task_meta = record
        .external_task_meta_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok());
    let task_id_for_recovery = task_id.clone();

    info!("[get_generate_image_job] calling provider.poll_task for job: {}, task_id: {}", job_id, task_id);
    match provider
        .poll_task_with_config(
            ProviderTaskHandle {
                task_id,
                metadata: task_meta,
            },
            provider_config,
        )
        .await
    {
        Ok(ProviderTaskPollResult::Running) => {
            clear_generation_job_poll_recovery(&app, record.job_id.as_str())?;
            record.poll_retry_count = 0;
            record.next_poll_at = None;
            record.recovery_requires_manual_requery = false;
            record.recovery_error = None;
            Ok(dto_from_record(&record))
        }
        Ok(ProviderTaskPollResult::Succeeded(image_source)) => {
            update_generation_job(
                &app,
                record.job_id.as_str(),
                "succeeded",
                Some(image_source.as_str()),
                None,
            )?;
            Ok(GenerationJobStatusDto {
                job_id: record.job_id,
                status: "succeeded".to_string(),
                result: Some(image_source),
                error: None,
                seed: None,
                external_task_id: record.external_task_id.clone(),
                recovery: None,
            })
        }
        Ok(ProviderTaskPollResult::SucceededWithMeta { url, seed }) => {
            info!("[get_generate_image_job] SucceededWithMeta: url={}, seed={:?}", url, seed);
            update_generation_job_with_seed(
                &app,
                record.job_id.as_str(),
                "succeeded",
                Some(url.as_str()),
                seed,
            )?;
            Ok(GenerationJobStatusDto {
                job_id: record.job_id,
                status: "succeeded".to_string(),
                result: Some(url),
                error: None,
                seed,
                external_task_id: record.external_task_id.clone(),
                recovery: None,
            })
        }
        Ok(ProviderTaskPollResult::Failed(message)) => {
            update_generation_job(
                &app,
                record.job_id.as_str(),
                "failed",
                None,
                Some(message.as_str()),
            )?;
            Ok(GenerationJobStatusDto {
                job_id: record.job_id,
                status: "failed".to_string(),
                result: None,
                error: Some(message),
                seed: None,
                external_task_id: record.external_task_id.clone(),
                recovery: None,
            })
        }
        Err(AIError::TaskFailed(message)) => {
            update_generation_job(
                &app,
                record.job_id.as_str(),
                "failed",
                None,
                Some(message.as_str()),
            )?;
            Ok(GenerationJobStatusDto {
                job_id: record.job_id,
                status: "failed".to_string(),
                result: None,
                error: Some(message),
                seed: None,
                external_task_id: record.external_task_id.clone(),
                recovery: None,
            })
        }
        Err(AIError::Network(error)) => {
            let error_msg = error.to_string();
            recover_generation_job_after_transient_poll_failure(
                &app,
                &mut record,
                task_id_for_recovery.as_str(),
                error_msg.as_str(),
            )
        }
        Err(AIError::Transient(error_msg)) => {
            recover_generation_job_after_transient_poll_failure(
                &app,
                &mut record,
                task_id_for_recovery.as_str(),
                error_msg.as_str(),
            )
        }
        Err(error) => {
            let error_msg = error.to_string();
            info!("[VideoJob] poll_task error for job {}: {}", job_id, error_msg);
            update_generation_job(
                &app,
                record.job_id.as_str(),
                "failed",
                None,
                Some(error_msg.as_str()),
            )?;
            Ok(GenerationJobStatusDto {
                job_id: record.job_id,
                status: "failed".to_string(),
                result: None,
                error: Some(error_msg),
                seed: None,
                external_task_id: record.external_task_id.clone(),
                recovery: None,
            })
        }
    }
}

#[tauri::command]
pub async fn generate_image(request: GenerateRequestDto) -> Result<String, String> {
    info!("Generating image with model: {}", request.model);

    let registry = get_registry();
    let provider = registry
        .resolve_provider_for_model(&request.model)
        .or_else(|| registry.get_default_provider())
        .ok_or_else(|| "Provider not found".to_string())?;

    let req = GenerateRequest {
        prompt: request.prompt,
        model: request.model,
        provider_id: request.provider_id,
        size: request.size,
        aspect_ratio: request.aspect_ratio,
        reference_images: request.reference_images,
        video_content: request.video_content,
        extra_params: request.extra_params,
        provider_config: request.provider_config,
        draft_task_id: request.draft_task_id,
    };

    provider.generate(req).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_models() -> Result<Vec<String>, String> {
    Ok(get_registry().list_models())
}
