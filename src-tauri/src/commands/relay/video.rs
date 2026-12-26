use super::{
    download_failed, invalid_input, local_error, submit, validate_project_id, JobRuntimeEnv,
    ManagedError, ManagedErrorCode, ManagedState, PublicRelayFile, PublicRelayJob, RelayFileFormat,
    RelayFileRole, RelayTask, RemoteFile, StagedBatch, MAX_RELAY_BYTES,
    RELAY_FILE_DOWNLOAD_TIMEOUT,
};
use crate::commands::image::{decode_asset_url_path, decode_file_url_path, write_file_atomic};
use crate::managed::types::VideoMode;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs::File, io::Read, path::Path};
use tauri::{AppHandle, Manager, State};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

// Keep all base64 references and the JSON envelope under the 48 MiB relay limit.
const MAX_REFERENCES: usize = 35 * 1024 * 1024;

#[derive(Deserialize)]
pub struct SubmitVideoJobRequest {
    public_model_id: String,
    project_id: String,
    client_request_id: String,
    prompt: String,
    images: Vec<String>,
    videos: Vec<String>,
    audios: Vec<String>,
    params: VideoParams,
}

#[derive(Deserialize, Serialize)]
struct VideoParams {
    mode: VideoMode,
    aspect_ratio: String,
    resolution: String,
    seconds: u32,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaKind {
    Videos,
    Audios,
}

fn too_large() -> ManagedError {
    ManagedError::non_retryable(ManagedErrorCode::InputTooLarge)
}

fn read_source(source: &str, budget: usize) -> Result<Vec<u8>, ManagedError> {
    if source.starts_with("data:") {
        let (meta, data) = source.split_once(',').ok_or_else(invalid_input)?;
        if !meta.ends_with(";base64") {
            return Err(invalid_input());
        }
        if data.len() > budget.div_ceil(3) * 4 {
            return Err(too_large());
        }
        let bytes = STANDARD.decode(data).map_err(|_| invalid_input())?;
        if bytes.len() > budget {
            return Err(too_large());
        }
        return Ok(bytes);
    }
    let path = if source.starts_with("asset://") {
        decode_asset_url_path(source).map_err(|_| invalid_input())?
    } else if source.starts_with("file://") {
        decode_file_url_path(source).into()
    } else {
        source.into()
    };
    if !path.is_absolute() {
        return Err(invalid_input());
    }
    let file = File::open(path).map_err(|_| invalid_input())?;
    let metadata = file.metadata().map_err(|_| invalid_input())?;
    if !metadata.is_file() {
        return Err(invalid_input());
    }
    if metadata.len() > budget as u64 {
        return Err(too_large());
    }
    let mut data = Vec::with_capacity(metadata.len() as usize + 1);
    file.take(budget as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| invalid_input())?;
    if data.len() > budget {
        return Err(too_large());
    }
    Ok(data)
}

fn image_mime(bytes: &[u8]) -> Result<&'static str, ManagedError> {
    use image::ImageFormat::*;
    match image::guess_format(bytes) {
        Ok(format @ (Jpeg | Png | WebP | Gif)) => Ok(format.to_mime_type()),
        _ => Err(invalid_input()),
    }
}

fn media_format(
    kind: MediaKind,
    bytes: &[u8],
) -> Result<(&'static str, &'static str), ManagedError> {
    let header = bytes.get(..12).ok_or_else(invalid_input)?;
    let brand = (&header[4..8] == b"ftyp").then_some(&header[8..12]);
    match kind {
        MediaKind::Videos => match brand {
            Some(b"qt  ") => Ok(("video/quicktime", "mov")),
            Some(b"isom" | b"mp41" | b"mp42" | b"avc1" | b"M4V " | b"MSNV") => {
                Ok(("video/mp4", "mp4"))
            }
            Some(id) if id.starts_with(b"iso") => Ok(("video/mp4", "mp4")),
            _ if header.starts_with(&[0x1a, 0x45, 0xdf, 0xa3])
                && bytes[..bytes.len().min(128)]
                    .windows(4)
                    .any(|w| w == b"webm") =>
            {
                Ok(("video/webm", "webm"))
            }
            _ => Err(invalid_input()),
        },
        MediaKind::Audios => match header {
            _ if matches!(brand, Some(b"M4A " | b"mp42" | b"isom")) => Ok(("audio/mp4", "m4a")),
            _ if header.starts_with(b"RIFF") && &header[8..] == b"WAVE" => Ok(("audio/wav", "wav")),
            _ if header.starts_with(b"fLaC") => Ok(("audio/flac", "flac")),
            _ if header.starts_with(b"OggS") => Ok(("audio/ogg", "ogg")),
            [0xff, b, ..] if b & 0xf6 == 0xf0 => Ok(("audio/aac", "aac")),
            _ if header.starts_with(b"ID3") || (header[0] == 0xff && header[1] & 0xe6 == 0xe2) => {
                Ok(("audio/mpeg", "mp3"))
            }
            _ => Err(invalid_input()),
        },
    }
}

fn persist_reference(
    root: &Path,
    id: &str,
    kind: MediaKind,
    data: &[u8],
) -> Result<String, ManagedError> {
    validate_project_id(id)?;
    let (_, ext) = media_format(kind, data)?;
    let directory = match kind {
        MediaKind::Videos => "videos",
        MediaKind::Audios => "audios",
    };
    let path = root
        .join("projects")
        .join(id)
        .join("uploads")
        .join(directory)
        .join(format!("{}.{}", Uuid::new_v4().simple(), ext));
    write_file_atomic(&path, data).map_err(local_error)?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn import_video_reference(
    app: AppHandle,
    source_path: String,
    project_id: String,
    kind: MediaKind,
) -> Result<String, ManagedError> {
    let root = app.path().app_data_dir().map_err(local_error)?;
    tokio::task::spawn_blocking(move || {
        let data = read_source(&source_path, MAX_REFERENCES)?;
        persist_reference(&root, &project_id, kind, &data)
    })
    .await
    .map_err(local_error)?
}

#[tauri::command]
pub async fn import_video_reference_bytes(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<String, ManagedError> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(invalid_input());
    };
    if bytes.len() > MAX_REFERENCES {
        return Err(too_large());
    }
    let header = |key: &str| {
        request
            .headers()
            .get(key)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(invalid_input)
    };
    let id = header("x-project-id")?.to_owned();
    let kind = match header("x-kind")? {
        "videos" => MediaKind::Videos,
        "audios" => MediaKind::Audios,
        _ => return Err(invalid_input()),
    };
    let root = app.path().app_data_dir().map_err(local_error)?;
    let bytes = bytes.clone();
    tokio::task::spawn_blocking(move || persist_reference(&root, &id, kind, &bytes))
        .await
        .map_err(local_error)?
}

fn references(
    sources: Vec<String>,
    budget: &mut usize,
    mime: impl Fn(&[u8]) -> Result<&'static str, ManagedError>,
) -> Result<Value, ManagedError> {
    let mut values = Vec::with_capacity(sources.len());
    for source in sources {
        let data = read_source(&source, *budget)?;
        *budget -= data.len();
        let mut reference = json!({"mime":mime(&data)?});
        reference["data"] = Value::String(STANDARD.encode(data));
        values.push(reference);
    }
    Ok(Value::Array(values))
}

fn video_body(req: SubmitVideoJobRequest) -> Result<Value, ManagedError> {
    if req.images.len() > 50
        || req.videos.len() > 10
        || req.audios.len() > 10
        || req.prompt.trim().is_empty()
        || req.prompt.encode_utf16().count() > 16000
    {
        return Err(invalid_input());
    }
    let mut budget = MAX_REFERENCES;
    let mut body = json!({
        "public_model_id":req.public_model_id, "client_request_id":req.client_request_id,
        "task":RelayTask::VideoGenerate, "params":req.params, "input":{"prompt":req.prompt}
    });
    let input = &mut body["input"];
    input["images"] = references(req.images, &mut budget, image_mime)?;
    input["videos"] = references(req.videos, &mut budget, |b| {
        media_format(MediaKind::Videos, b).map(|v| v.0)
    })?;
    input["audios"] = references(req.audios, &mut budget, |b| {
        media_format(MediaKind::Audios, b).map(|v| v.0)
    })?;
    Ok(body)
}

#[tauri::command]
pub async fn submit_video_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    req: SubmitVideoJobRequest,
) -> Result<PublicRelayJob, ManagedError> {
    let env = JobRuntimeEnv::from_app(&app)?;
    let owner = state.relay_owner()?;
    validate_project_id(&req.project_id)?;
    let project = req.project_id.clone();
    let body = tokio::task::spawn_blocking(move || video_body(req))
        .await
        .map_err(local_error)??;
    submit(
        &env,
        state.inner(),
        owner,
        project,
        RelayTask::VideoGenerate,
        body,
    )
    .await
}

#[tauri::command]
pub async fn recover_video_job(
    app: AppHandle,
    state: State<'_, ManagedState>,
    project_id: String,
    client_request_id: String,
) -> Result<PublicRelayJob, ManagedError> {
    recover_video(
        &JobRuntimeEnv::from_app(&app)?,
        state.inner(),
        &project_id,
        &client_request_id,
    )
    .await
}

async fn recover_video(
    env: &JobRuntimeEnv,
    state: &ManagedState,
    project_id: &str,
    client_request_id: &str,
) -> Result<PublicRelayJob, ManagedError> {
    validate_project_id(project_id)?;
    let request_id = super::job_uuid(client_request_id)?;
    if request_id.get_version_num() != 4 {
        return Err(super::not_found());
    }
    let (epoch, owner) = state.relay_owner()?;
    let path = format!("/by-request/{request_id}");
    let response = state
        .relay_call(epoch, &owner, reqwest::Method::GET, Some(&path), None)
        .await?;
    let unavailable = || ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable);
    let found: super::SubmittedJob = response.json().await.map_err(|_| unavailable())?;
    super::job_uuid(&found.job_id).map_err(|_| unavailable())?;
    // Even a completed remote job needs the normal owner-scoped poll and local file publication.
    state.with_relay_session(epoch, &owner, || {
        super::record_job(
            &super::open_db_at(&env.db_path)?,
            &owner,
            project_id,
            RelayTask::VideoGenerate,
            found.job_id,
        )
    })
}

pub(super) async fn stage_video(
    state: &ManagedState,
    project: &Path,
    job_id: Uuid,
    files: Vec<RemoteFile>,
) -> Result<StagedBatch, ManagedError> {
    let [video] = <[RemoteFile; 1]>::try_from(files).map_err(|_| download_failed("file count"))?;
    if video.role != RelayFileRole::Video
        || video.format != RelayFileFormat::Mp4
        || video.index.is_some()
    {
        return Err(download_failed("file type"));
    }
    let mut response = state
        .relay_file(video.download_url, RELAY_FILE_DOWNLOAD_TIMEOUT)
        .await?;
    if response
        .content_length()
        .is_some_and(|len| len > MAX_RELAY_BYTES as u64)
    {
        return Err(download_failed("file too large"));
    }
    let mut batch = StagedBatch::new(project).await?;
    let dir = batch.stage.join("videos");
    tokio::fs::create_dir(&dir).await.map_err(download_failed)?;
    let name = format!("video-{}.mp4", &job_id.simple().to_string()[..12]);
    let mut output = tokio::fs::File::create_new(dir.join(&name))
        .await
        .map_err(download_failed)?;
    let mut length = 0;
    let mut header = Vec::with_capacity(12);
    while let Some(chunk) = response.chunk().await.map_err(download_failed)? {
        length += chunk.len();
        if length > MAX_RELAY_BYTES {
            return Err(download_failed("file too large"));
        }
        header.extend_from_slice(&chunk[..chunk.len().min(12 - header.len())]);
        output.write_all(&chunk).await.map_err(download_failed)?;
    }
    if length <= 12
        || !matches!(
            media_format(MediaKind::Videos, &header),
            Ok(("video/mp4", _))
        )
    {
        return Err(download_failed("invalid mp4"));
    }
    output.flush().await.map_err(download_failed)?;
    drop(output);
    batch.files.push(PublicRelayFile {
        role: video.role,
        format: video.format,
        index: None,
        path: batch
            .outputs
            .join("videos")
            .join(&batch.batch_name)
            .join(name)
            .to_string_lossy()
            .into_owned(),
    });
    Ok(batch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn video_request() -> SubmitVideoJobRequest {
        serde_json::from_value(json!({
            "public_model_id":"video",
            "project_id":"p",
            "client_request_id":Uuid::new_v4().to_string(),
            "prompt":"静止镜头",
            "images":[], "videos":[], "audios":[],
            "params":{"mode":"text","aspect_ratio":"16:9","resolution":"720p","seconds":0}
        }))
        .unwrap()
    }

    #[test]
    fn fixed_duration_text_submission_preserves_zero_and_empty_reference_arrays() {
        let req = video_request();
        let id = req.client_request_id.clone();
        let body = video_body(req).unwrap();
        assert_eq!(
            body,
            json!({
                "public_model_id":"video","client_request_id":id,"task":"video_generate",
                "input":{"prompt":"静止镜头","images":[],"videos":[],"audios":[]},
                "params":{"mode":"text","aspect_ratio":"16:9","resolution":"720p","seconds":0}
            })
        );
    }

    #[test]
    fn adaptive_aspect_ratio_survives_video_submission() {
        let mut req = video_request();
        req.params = serde_json::from_value(json!({
            "mode": "text", "aspect_ratio": "adaptive", "resolution": "720p", "seconds": 5
        }))
        .unwrap();
        assert_eq!(
            video_body(req).unwrap()["params"]["aspect_ratio"],
            "adaptive"
        );
    }

    #[test]
    fn references_keep_order_and_send_contents_without_local_paths() {
        let root = tempfile::tempdir().unwrap();
        let image_path = root.path().join("frame 一.png");
        let pixels = image::DynamicImage::new_rgb8(256, 128);
        pixels.save(&image_path).unwrap();
        let mut jpeg = std::io::Cursor::new(Vec::new());
        pixels
            .write_to(&mut jpeg, image::ImageFormat::Jpeg)
            .unwrap();
        let jpeg = STANDARD.encode(jpeg.into_inner());
        let wav=b"RIFF\x26\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\x02\0\0\0\0\0";
        let audio_path = persist_reference(root.path(), "p", MediaKind::Audios, wav).unwrap();
        assert!(Path::new(&audio_path).starts_with(root.path().join("projects/p/uploads/audios")));
        assert_eq!(fs::read(&audio_path).unwrap(), wav);
        let mut req = video_request();
        req.params.mode = VideoMode::Reference;
        req.params.seconds = 10;
        req.prompt = "@图片1 @图片2 @音频1".to_owned();
        req.images = vec![
            url::Url::from_file_path(&image_path).unwrap().to_string(),
            format!("data:image/jpeg;base64,{jpeg}"),
        ];
        req.audios = vec![audio_path];
        let body = video_body(req).unwrap();
        assert_eq!(
            body["input"],
            json!({
                "prompt":"@图片1 @图片2 @音频1",
                "images":[
                    {"mime":"image/png","data":STANDARD.encode(fs::read(image_path).unwrap())},
                    {"mime":"image/jpeg","data":jpeg}
                ],
                "videos":[], "audios":[{"mime":"audio/wav","data":STANDARD.encode(wav)}]
            })
        );
        assert_eq!(body["params"]["mode"], "reference");
        assert_eq!(body["params"]["seconds"], 10);
    }

    #[test]
    fn rejects_invalid_media_and_caps_aggregate_reference_bytes() {
        let root = tempfile::tempdir().unwrap();
        let fake_video = root.path().join("bad.mp4");
        fs::write(&fake_video, b"<html>access denied</html>").unwrap();
        let mut req = video_request();
        req.videos.push(fake_video.to_str().unwrap().to_owned());
        assert_eq!(
            video_body(req).unwrap_err().code,
            ManagedErrorCode::InvalidInput
        );
        let mut req = video_request();
        let oversized = root.path().join("large.mp4");
        File::create(&oversized)
            .unwrap()
            .set_len(MAX_REFERENCES as u64)
            .unwrap();
        let image = root.path().join("small.png");
        image::DynamicImage::new_rgb8(128, 128)
            .save(&image)
            .unwrap();
        req.images.push(image.to_str().unwrap().to_owned());
        req.videos.push(oversized.to_str().unwrap().to_owned());
        assert_eq!(
            video_body(req).unwrap_err().code,
            ManagedErrorCode::InputTooLarge
        );
        assert_eq!(
            persist_reference(root.path(), "../bad", MediaKind::Videos, b"")
                .unwrap_err()
                .code,
            ManagedErrorCode::InvalidInput
        );
        assert!(!root.path().join("projects").exists());
    }

    #[test]
    fn recovered_job_survives_reopen_and_stays_bound_to_its_project_and_owner() {
        use super::super::{finish, open_db_at, record_job, RelayStatus};
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("jobs.db");
        let id = Uuid::new_v4().to_string();
        let record = |owner: &str, project: &str| {
            record_job(
                &open_db_at(&path).unwrap(),
                owner,
                project,
                RelayTask::VideoGenerate,
                id.clone(),
            )
        };
        let mut job = record("alice", "project").unwrap();
        assert_eq!(job.status, RelayStatus::Running);
        assert_eq!(
            record("bob", "project").unwrap_err().code,
            ManagedErrorCode::JobNotFound
        );
        assert_eq!(
            record("alice", "other").unwrap_err().code,
            ManagedErrorCode::JobNotFound
        );
        job.status = RelayStatus::Failed;
        job.error = Some(ManagedError::non_retryable(
            ManagedErrorCode::UpstreamFailed,
        ));
        assert!(finish(&open_db_at(&path).unwrap(), "alice", &job).unwrap());
        assert_eq!(record("alice", "project").unwrap(), job);
    }

    #[tokio::test]
    async fn video_refuses_cross_origin_and_non_ticket_urls_before_staging() {
        let root = tempfile::tempdir().unwrap();
        let state = ManagedState::with_base_url("https://control.invalid".to_owned());
        for url in [
            "https://other.invalid/api/v1/client/relay-files/ticket",
            "https://control.invalid/api/v1/client/other/ticket",
            "https://control.invalid.evil.invalid/api/v1/client/relay-files/ticket",
        ] {
            let file = RemoteFile {
                role: RelayFileRole::Video,
                format: RelayFileFormat::Mp4,
                index: None,
                download_url: url.parse().unwrap(),
            };
            let result = stage_video(&state, root.path(), Uuid::new_v4(), vec![file]).await;
            assert!(matches!(result,Err(err) if err.code==ManagedErrorCode::DownloadFailed));
            assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
        }
    }
}
