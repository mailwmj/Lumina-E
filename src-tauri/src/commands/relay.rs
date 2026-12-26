mod files;
pub mod video;

use self::files::{export, prepare_image, write_parts_zip};
use super::ai::{is_job_still_running, job_poll_lock, now_ms, open_db_at, validate_project_id, JobRuntimeEnv, PublicJobRecovery};
use super::image::{download_http_bytes, strip_image_metadata};
use crate::managed::control_plane::relay_error;
use reqwest::Method;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{fs, future::Future, path::{Path, PathBuf}, time::Duration};
use url::Url;
use uuid::Uuid;
use crate::managed::{ManagedError, ManagedErrorCode, ManagedState};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tauri::{AppHandle, State};

#[derive(Deserialize)]
pub struct SubmitModel3dJobRequest {
    pub public_model_id: String,
    pub project_id: String,
    pub client_request_id: String,
    pub prompt: Option<String>,
    pub style: Option<String>,
    pub views: Option<BTreeMap<View3d, String>>,
    pub params: Model3dParams,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum View3d {
    Front,
    Back,
    Left,
    Right,
    LeftFront,
    RightFront,
    Top,
    Bottom,
}

#[derive(Deserialize, Serialize)]
pub struct Model3dParams {
    pub generate_type: GenerateType,
    pub face_count: u32,
    pub face_strict: bool,
    pub pbr: bool,
    pub tex_resolution: String,
    pub tex_format: String,
    pub seamless: bool,
    pub keep_lighting: bool,
    pub ao_strength: f64,
    pub model_format: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GenerateType {
    Textured,
    Geometry,
}

#[derive(Deserialize)]
pub struct SubmitModel3dSplitJobRequest {
    pub public_model_id: String,
    pub project_id: String,
    pub client_request_id: String,
    pub source_job_id: String,
}

#[derive(Deserialize)]
pub struct SubmitImageMattingJobRequest {
    pub public_model_id: String,
    pub project_id: String,
    pub client_request_id: String,
    pub image_path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayTask {
    Model3dGenerate,
    Model3dSplit,
    ImageMatting,
    VideoGenerate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayStatus {
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayFileRole {
    Model,
    Preview,
    Part,
    Image,
    Video,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayFileFormat {
    Glb,
    ObjZip,
    Fbx,
    Stl,
    Usdz,
    Png,
    Mp4,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct PublicRelayFile {
    pub role: RelayFileRole,
    pub format: RelayFileFormat,
    pub index: Option<u32>,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct PublicRelayResult {
    pub files: Vec<PublicRelayFile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct PublicRelayJob {
    pub job_id: String,
    pub task: RelayTask,
    pub status: RelayStatus,
    pub error: Option<ManagedError>,
    pub recovery: Option<PublicJobRecovery>,
    pub result: Option<PublicRelayResult>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ExportDestination {
    Path { path: String },
    Directory { path: String, file_name: String },
}

#[derive(Deserialize)]
pub struct ExportModelFileRequest {
    pub source_path: String,
    pub destination: ExportDestination,
}

#[derive(Deserialize)]
pub struct ExportModelPartsZipRequest {
    pub part_paths: Vec<String>,
    pub destination: ExportDestination,
}

const MAX_RELAY_BYTES: usize = 256 * 1024 * 1024;
/// Large model files stream through the control plane, so relay downloads get
/// their own budget instead of the shorter upstream `async_timeout`.
const RELAY_FILE_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);

fn invalid_input() -> ManagedError {
    ManagedError::non_retryable(ManagedErrorCode::InvalidInput)
}

fn not_found() -> ManagedError {
    ManagedError::non_retryable(ManagedErrorCode::JobNotFound)
}

fn local_error(_: impl std::fmt::Display) -> ManagedError {
    ManagedError::non_retryable(ManagedErrorCode::UpstreamError)
}

fn download_failed(_: impl std::fmt::Display) -> ManagedError {
    ManagedError::retryable(ManagedErrorCode::DownloadFailed)
}

#[derive(Deserialize)]
struct SubmittedJob {
    job_id: String,
    status: RemoteStatus,
}

#[derive(Deserialize)]
struct RemoteJob {
    job_id: String,
    task: RelayTask,
    status: RemoteStatus,
    error: Option<RemoteError>,
    #[serde(default)]
    files: Vec<RemoteFile>,
}

#[derive(Deserialize)]
struct RemoteError {
    code: String,
    retryable: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum RemoteStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Deserialize)]
struct RemoteFile {
    role: RelayFileRole,
    format: RelayFileFormat,
    index: Option<u32>,
    #[serde(deserialize_with = "deserialize_download_url")]
    download_url: Url,
}

fn deserialize_download_url<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Url, D::Error> {
    let value = String::deserialize(de)?;
    Url::parse(&value).map_err(serde::de::Error::custom)
}

struct RelayRecord {
    project_id: String,
    job: PublicRelayJob,
}

impl RelayTask {
    fn as_str(self) -> &'static str {
        match self {
            Self::Model3dGenerate => "model3d_generate",
            Self::Model3dSplit => "model3d_split",
            Self::ImageMatting => "image_matting",
            Self::VideoGenerate => "video_generate",
        }
    }
}

impl RelayStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

fn job_uuid(job_id: &str) -> Result<Uuid, ManagedError> {
    Uuid::parse_str(job_id).ok()
        .filter(|id| id.to_string() == job_id)
        .ok_or_else(not_found)
}

async fn submit(
    env: &JobRuntimeEnv,
    state: &ManagedState,
    (epoch, owner): (u64, String),
    project_id: String,
    task: RelayTask,
    body: Value,
) -> Result<PublicRelayJob, ManagedError> {
    validate_project_id(&project_id)?;
    let response = state.relay_call(epoch, &owner, Method::POST, None, Some(&body)).await?;
    let submitted: SubmittedJob = response.json().await
        .map_err(|_| ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable))?;
    job_uuid(&submitted.job_id).map_err(|_| ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable))?;
    if !matches!(submitted.status, RemoteStatus::Queued | RemoteStatus::Running) {
        return Err(ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable));
    }

    state.with_relay_session(epoch, &owner, || {
        record_job(
            &open_db_at(&env.db_path)?,
            &owner,
            &project_id,
            task,
            submitted.job_id,
        )
    })
}

fn record_job(
    conn: &Connection,
    owner: &str,
    project_id: &str,
    task: RelayTask,
    job_id: String,
) -> Result<PublicRelayJob, ManagedError> {
    conn.execute(
        "INSERT INTO ai_generation_jobs
            (job_id, job_kind, owner_user_id, provider_id, usage_action, output_scope, status, resumable, created_at, updated_at)
         VALUES (?1, 'relay', ?2, 'managed', ?3, ?4, 'running', 1, ?5, ?5)
         ON CONFLICT(job_id) DO NOTHING",
        params![job_id, owner, task.as_str(), project_id, now_ms()],
    ).map_err(local_error)?;
    let record = load_record(conn, job_id, owner)?;
    if record.job.task != task || record.project_id != project_id {
        return Err(not_found());
    }
    Ok(record.job)
}

async fn submit_model(
    env: &JobRuntimeEnv,
    state: &ManagedState,
    req: SubmitModel3dJobRequest,
) -> Result<PublicRelayJob, ManagedError> {
    let owner = state.relay_owner()?;
    let body = tokio::task::spawn_blocking(move || {
        let mut input = serde_json::Map::new();
        if let Some(prompt) = req.prompt {
            input.insert("prompt".into(), Value::String(prompt));
        }
        if let Some(style) = req.style {
            input.insert("style".into(), Value::String(style));
        }
        if let Some(views) = req.views {
            let multi_view = views.keys().any(|view| *view != View3d::Front);
            let mut prepared = BTreeMap::new();
            for (view, path) in views {
                prepared.insert(view, prepare_image(&path, multi_view)?);
            }
            input.insert("views".into(), serde_json::to_value(prepared).map_err(local_error)?);
        }
        let body = json!({"public_model_id": req.public_model_id, "client_request_id": req.client_request_id,
            "task": RelayTask::Model3dGenerate, "input": input, "params": req.params});
        Ok::<_, ManagedError>((req.project_id, body))
    }).await.map_err(local_error)??;
    submit(env, state, owner, body.0, RelayTask::Model3dGenerate, body.1).await
}

async fn submit_split(
    env: &JobRuntimeEnv,
    state: &ManagedState,
    req: SubmitModel3dSplitJobRequest,
) -> Result<PublicRelayJob, ManagedError> {
    let task = RelayTask::Model3dSplit;
    let body = json!({"public_model_id": req.public_model_id, "client_request_id": req.client_request_id,
        "task": task, "input": { "source_job_id": req.source_job_id }});
    submit(env, state, state.relay_owner()?, req.project_id, task, body).await
}

async fn submit_matting(
    env: &JobRuntimeEnv,
    state: &ManagedState,
    req: SubmitImageMattingJobRequest,
) -> Result<PublicRelayJob, ManagedError> {
    let owner = state.relay_owner()?;
    let image = tokio::task::spawn_blocking(move || prepare_image(&req.image_path, false))
        .await.map_err(local_error)??;
    let task = RelayTask::ImageMatting;
    let body = json!({"public_model_id": req.public_model_id, "client_request_id": req.client_request_id,
        "task": task, "input": { "image": image }});
    submit(env, state, owner, req.project_id, task, body).await
}

fn load_record(conn: &Connection, job_id: String, owner: &str) -> Result<RelayRecord, ManagedError> {
    let row = conn.query_row(
        "SELECT usage_action, output_scope, status, error, error_retryable, result, poll_retry_count, recovery_error
         FROM ai_generation_jobs WHERE job_id = ?1 AND job_kind = 'relay' AND owner_user_id = ?2",
        params![job_id, owner],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?,
            row.get::<_, Option<String>>(3)?, row.get::<_, Option<bool>>(4)?, row.get::<_, Option<String>>(5)?, row.get::<_, u32>(6)?, row.get::<_, Option<String>>(7)?)),
    ).optional().map_err(local_error)?.ok_or_else(not_found)?;
    let (task, project_id, status, error, retryable, result, retry_count, recovery_error) = row;
    let error = error.map(|code| serde_json::from_value(json!({"code":code,"retryable":retryable.unwrap_or(false)})))
        .transpose().map_err(local_error)?;
    Ok(RelayRecord {
        project_id,
        job: PublicRelayJob {
            job_id,
            task: serde_json::from_value(json!(task)).map_err(local_error)?,
            status: serde_json::from_value(json!(status)).map_err(local_error)?,
            error,
            recovery: recovery_error.map(|code| {
                serde_json::from_value(json!({"code": code, "retryable": true})).map(|error| PublicJobRecovery {
                    retry_count,
                    next_retry_at: None,
                    requires_manual_requery: false,
                    last_error: Some(error),
                })
            }).transpose().map_err(local_error)?,
            result: result.map(|result| serde_json::from_str(&result)).transpose().map_err(local_error)?,
        },
    })
}

fn finish(
    conn: &Connection,
    owner: &str,
    job: &PublicRelayJob,
) -> Result<bool, ManagedError> {
    let result = job.result.as_ref().map(serde_json::to_string).transpose().map_err(local_error)?;
    conn.execute(
        "UPDATE ai_generation_jobs SET status = ?1, error = ?2, error_retryable = ?3, result = ?4,
            updated_at = ?5, poll_retry_count = 0, recovery_error = NULL
         WHERE job_id = ?6 AND job_kind = 'relay' AND owner_user_id = ?7 AND status = 'running'",
        params![job.status.as_str(), job.error.as_ref().map(|error| error.code.as_str()),
            job.error.as_ref().map(|error| error.retryable), result, now_ms(), job.job_id, owner],
    ).map(|rows| rows == 1).map_err(local_error)
}

async fn poll(env: &JobRuntimeEnv, state: &ManagedState, job_id: String) -> Result<PublicRelayJob, ManagedError> {
    poll_with_download(env, state, job_id, |url, timeout| {
        download_http_bytes(url, None, "relay", timeout, MAX_RELAY_BYTES, reqwest::Client::builder)
    }).await
}

async fn poll_with_download<F, Fut>(
    env: &JobRuntimeEnv,
    state: &ManagedState,
    job_id: String,
    download: F,
) -> Result<PublicRelayJob, ManagedError>
where
    F: Fn(Url, Duration) -> Fut,
    Fut: Future<Output = Result<Vec<u8>, ManagedError>>,
{
    let uuid = job_uuid(&job_id)?;
    let (epoch, owner) = state.relay_owner()?;
    let lock = job_poll_lock(&job_id);
    let _poll_guard = lock.lock().await;
    let RelayRecord { project_id, mut job } = state.with_relay_session(epoch, &owner, || {
        load_record(&open_db_at(&env.db_path)?, job_id.clone(), &owner)
    })?;
    if job.status != RelayStatus::Running {
        return Ok(job);
    }
    let response = state.relay_call(epoch, &owner, Method::GET, Some(&format!("/{job_id}")), None).await;
    let remote: RemoteJob = match response {
        Ok(response) => response.json().await
            .map_err(|_| ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable))?,
        Err(error) if error.code == ManagedErrorCode::JobNotFound => {
            job.status = RelayStatus::Failed;
            job.error = Some(error);
            return state.with_relay_session(epoch, &owner, || {
                let conn = open_db_at(&env.db_path)?;
                finish(&conn, &owner, &job)?;
                Ok(load_record(&conn, job_id, &owner)?.job)
            });
        }
        Err(error) => return Err(error),
    };
    if remote.job_id != job_id || remote.task != job.task {
        return Err(ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable));
    }
    let mut batch = None;
    match remote.status {
        RemoteStatus::Queued | RemoteStatus::Running => {}
        RemoteStatus::Cancelled => job.status = RelayStatus::Cancelled,
        RemoteStatus::Failed => {
            job.status = RelayStatus::Failed;
            job.error = Some(match remote.error {
                Some(error) => {
                    let mut mapped = relay_error(Some(&error.code));
                    if mapped.code == ManagedErrorCode::ControlPlaneUnavailable {
                        ManagedError::non_retryable(ManagedErrorCode::UpstreamFailed)
                    } else {
                        mapped.retryable = error.retryable;
                        mapped
                    }
                }
                None => ManagedError::non_retryable(ManagedErrorCode::UpstreamFailed),
            });
        }
        RemoteStatus::Succeeded => {
            validate_project_id(&project_id)?;
            let project = env.app_data_dir.join("projects").join(project_id);
            let staged = if job.task == RelayTask::VideoGenerate {
                video::stage_video(state, &project, uuid, remote.files).await
            } else {
                stage_files(
                    &project,
                    uuid,
                    remote.files,
                    RELAY_FILE_DOWNLOAD_TIMEOUT,
                    download,
                )
                .await
            };
            match staged {
                Ok(staged) => {
                    job.status = RelayStatus::Succeeded;
                    job.result = Some(PublicRelayResult { files: staged.files.clone() });
                    batch = Some(staged);
                }
                Err(error) => {
                    return state.with_relay_session(epoch, &owner, || {
                        let conn = open_db_at(&env.db_path)?;
                        conn.execute(
                            "UPDATE ai_generation_jobs SET poll_retry_count = poll_retry_count + 1,
                               recovery_error = ?1, updated_at = ?2
                             WHERE job_id = ?3 AND owner_user_id = ?4 AND job_kind = 'relay' AND status = 'running'",
                            params![error.code.as_str(), now_ms(), job_id, owner],
                        ).map_err(local_error)?;
                        Ok(load_record(&conn, job_id, &owner)?.job)
                    });
                }
            }
        }
    }

    state.with_relay_session(epoch, &owner, || {
        let mut conn = open_db_at(&env.db_path)?;
        if job.status != RelayStatus::Running && is_job_still_running(&env.db_path, &job_id)? {
            let tx = conn.transaction().map_err(local_error)?;
            if finish(&tx, &owner, &job)? {
                if let Some(staged) = batch {
                    // A remote success is visible to callers only after all files are in place.
                    staged.publish(|| tx.commit().map_err(local_error))?;
                } else {
                    tx.commit().map_err(local_error)?;
                }
            }
        }
        Ok(load_record(&conn, job_id, &owner)?.job)
    })
}

async fn cancel(env: &JobRuntimeEnv, state: &ManagedState, job_id: String) -> Result<(), ManagedError> {
    job_uuid(&job_id)?;
    let (epoch, owner) = state.relay_owner()?;
    let send = state.with_relay_session(epoch, &owner, || {
        let conn = open_db_at(&env.db_path)?;
        let mut job = load_record(&conn, job_id.clone(), &owner)?.job;
        if job.status == RelayStatus::Running {
            job.status = RelayStatus::Cancelled;
            return finish(&conn, &owner, &job);
        }
        Ok(job.status == RelayStatus::Cancelled)
    })?;
    if send {
        let result = state.relay_call(epoch, &owner, Method::POST, Some(&format!("/{job_id}/cancel")), None).await;
        match result {
            Ok(_) => (),
            Err(error) if error.code == ManagedErrorCode::JobNotFound => (),
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

struct StagedBatch {
    stage: PathBuf,
    outputs: PathBuf,
    batch_name: String,
    files: Vec<PublicRelayFile>,
}

impl Drop for StagedBatch {
    fn drop(&mut self) {
        if fs::remove_dir_all(&self.stage).is_err() {
            tracing::warn!(code = "download_failed", "relay staging cleanup failed");
        }
    }
}

impl StagedBatch {
    async fn new(project: &Path) -> Result<Self, ManagedError> {
        let batch_name = Uuid::new_v4().simple().to_string();
        let stage = project.join(format!(".relay-{batch_name}"));
        tokio::fs::create_dir_all(&stage)
            .await
            .map_err(download_failed)?;
        Ok(Self {
            stage,
            outputs: project.join("outputs"),
            batch_name,
            files: Vec::new(),
        })
    }

    fn publish(self, commit: impl FnOnce() -> Result<(), ManagedError>) -> Result<(), ManagedError> {
        let mut published = Vec::new();
        let result = (|| {
            for kind in ["models", "images", "videos"] {
                let from = self.stage.join(kind);
                if from.is_dir() {
                    let parent = self.outputs.join(kind);
                    fs::create_dir_all(&parent).map_err(download_failed)?;
                    let target = parent.join(&self.batch_name);
                    fs::rename(from, &target).map_err(download_failed)?;
                    published.push(target);
                }
            }
            commit()
        })();
        if result.is_err() {
            for path in published {
                if fs::remove_dir_all(path).is_err() {
                    tracing::warn!(code = "download_failed", "relay publication rollback failed");
                }
            }
        }
        result
    }
}

async fn stage_files<F, Fut>(
    project: &Path,
    job_id: Uuid,
    files: Vec<RemoteFile>,
    timeout: Duration,
    download: F,
) -> Result<StagedBatch, ManagedError>
where
    F: Fn(Url, Duration) -> Fut,
    Fut: Future<Output = Result<Vec<u8>, ManagedError>>,
{
    if files.is_empty() {
        return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
    }
    let mut batch = StagedBatch::new(project).await?;
    let id = job_id.simple().to_string();
    let prefix = format!("model-{}", &id[..12]);
    for file in files {
        let (kind, name) = match (file.role, file.format, file.index) {
            (RelayFileRole::Model, format, None) => {
                let ext = match format {
                    RelayFileFormat::Glb => "glb",
                    RelayFileFormat::ObjZip => "zip",
                    RelayFileFormat::Fbx => "fbx",
                    RelayFileFormat::Stl => "stl",
                    RelayFileFormat::Usdz => "usdz",
                    RelayFileFormat::Png | RelayFileFormat::Mp4 => {
                        return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
                    }
                };
                ("models", format!("{prefix}.{ext}"))
            }
            (RelayFileRole::Part, RelayFileFormat::Glb, Some(index)) => {
                ("models", format!("{prefix}-part-{}.glb", u64::from(index) + 1))
            }
            (RelayFileRole::Preview | RelayFileRole::Image, RelayFileFormat::Png, None) => {
                ("images", format!("{prefix}.png"))
            }
            _ => return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed)),
        };
        let dir = batch.stage.join(kind);
        tokio::fs::create_dir_all(&dir).await.map_err(download_failed)?;
        let path = dir.join(&name);
        if path.exists() {
            return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
        }
        let mut bytes = download(file.download_url, timeout).await?;
        if kind == "images" {
            bytes = tokio::task::spawn_blocking(move || {
                let (bytes, extension) = strip_image_metadata(&bytes).map_err(download_failed)?;
                if extension != "png" {
                    return Err(ManagedError::retryable(ManagedErrorCode::DownloadFailed));
                }
                Ok(bytes)
            }).await.map_err(download_failed)??;
        }
        tokio::fs::write(path, bytes).await.map_err(download_failed)?;
        batch.files.push(PublicRelayFile {
            role: file.role,
            format: file.format,
            index: file.index,
            path: batch.outputs.join(kind).join(&batch.batch_name).join(name).to_string_lossy().into_owned(),
        });
    }
    Ok(batch)
}

#[tauri::command]
pub async fn submit_model3d_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    req: SubmitModel3dJobRequest,
) -> Result<PublicRelayJob, ManagedError> {
    submit_model(&JobRuntimeEnv::from_app(&app)?, state.inner(), req).await
}

#[tauri::command]
pub async fn submit_model3d_split_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    req: SubmitModel3dSplitJobRequest,
) -> Result<PublicRelayJob, ManagedError> {
    submit_split(&JobRuntimeEnv::from_app(&app)?, state.inner(), req).await
}

#[tauri::command]
pub async fn submit_image_matting_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    req: SubmitImageMattingJobRequest,
) -> Result<PublicRelayJob, ManagedError> {
    submit_matting(&JobRuntimeEnv::from_app(&app)?, state.inner(), req).await
}

#[tauri::command]
pub async fn get_relay_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    job_id: String,
) -> Result<PublicRelayJob, ManagedError> {
    poll(&JobRuntimeEnv::from_app(&app)?, state.inner(), job_id).await
}

#[tauri::command]
pub async fn cancel_relay_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    job_id: String,
) -> Result<(), ManagedError> {
    cancel(&JobRuntimeEnv::from_app(&app)?, state.inner(), job_id).await
}

#[tauri::command]
pub async fn export_model_file(req: ExportModelFileRequest) -> Result<String, ManagedError> {
    tokio::task::spawn_blocking(move || export(req.destination, |file| {
        std::io::copy(&mut fs::File::open(req.source_path)?, file).map(|_| ())
    })).await.map_err(local_error)?
}

#[tauri::command]
pub async fn export_model_parts_zip(req: ExportModelPartsZipRequest) -> Result<String, ManagedError> {
    tokio::task::spawn_blocking(move || export(req.destination, |file| {
        write_parts_zip(file, req.part_paths)
    })).await.map_err(local_error)?
}

#[cfg(test)]
mod tests;
