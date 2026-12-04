use super::ai::PublicJobRecovery;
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

fn unavailable() -> ManagedError {
    ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable)
}

#[tauri::command]
pub async fn submit_model3d_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    req: SubmitModel3dJobRequest,
) -> Result<PublicRelayJob, ManagedError> {
    let _ = (app, state, req);
    Err(unavailable())
}

#[tauri::command]
pub async fn submit_model3d_split_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    req: SubmitModel3dSplitJobRequest,
) -> Result<PublicRelayJob, ManagedError> {
    let _ = (app, state, req);
    Err(unavailable())
}

#[tauri::command]
pub async fn submit_image_matting_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    req: SubmitImageMattingJobRequest,
) -> Result<PublicRelayJob, ManagedError> {
    let _ = (app, state, req);
    Err(unavailable())
}

#[tauri::command]
pub async fn get_relay_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    job_id: String,
) -> Result<PublicRelayJob, ManagedError> {
    let _ = (app, state, job_id);
    Err(unavailable())
}

#[tauri::command]
pub async fn cancel_relay_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    job_id: String,
) -> Result<(), ManagedError> {
    let _ = (app, state, job_id);
    Err(unavailable())
}

#[tauri::command]
pub async fn export_model_file(req: ExportModelFileRequest) -> Result<String, ManagedError> {
    let _ = req;
    Err(unavailable())
}

#[tauri::command]
pub async fn export_model_parts_zip(req: ExportModelPartsZipRequest) -> Result<String, ManagedError> {
    let _ = req;
    Err(unavailable())
}
