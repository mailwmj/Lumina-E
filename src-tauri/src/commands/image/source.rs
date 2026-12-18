use super::{
    decode_asset_url_path, decode_file_url_path, extension_from_mime, extension_from_path_like,
    normalize_extension, parse_data_url,
};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

const CANVAS_INPUT_BYTES: usize = 64 * 1024 * 1024;

pub struct CanvasImageQueue(Arc<Semaphore>);

impl CanvasImageQueue {
    pub(crate) fn new() -> Self {
        // Preview, upload and tier creation can each expand a single 8K RGBA
        // image to 256 MiB before allocating any resize or encoder buffers.
        Self(Arc::new(Semaphore::new(1)))
    }

    pub(crate) async fn acquire(&self) -> Result<OwnedSemaphorePermit, String> {
        self.0
            .clone()
            .acquire_owned()
            .await
            .map_err(|err| err.to_string())
    }

    pub(super) async fn load_data_url(&self, file_path: String) -> Result<String, String> {
        let permit = self.acquire().await?;
        tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            let bytes = read_canvas_file(Path::new(&file_path))?;
            super::preview_source_decoder(&bytes)?;
            let mime = match image::guess_format(&bytes) {
                Ok(format) => format.to_mime_type(),
                Err(error) => return Err(super::decode_error(error)),
            };
            Ok(encode_data_url(mime, &bytes))
        })
        .await
        .map_err(|error| format!("load_image task failed: {error}"))?
    }
}

pub(super) fn resource_limit(reason: &'static str) -> String {
    tracing::warn!(target: "lumina_lib::commands::image", "canvas image rejected: {reason}");
    "image_resource_limit".into()
}

pub(super) fn check_input_size(bytes: usize) -> Result<(), String> {
    if bytes > CANVAS_INPUT_BYTES {
        return Err(resource_limit("bytes"));
    }
    Ok(())
}

fn read_canvas_file(path: &Path) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|e| format!("Failed to open image file: {e}"))?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    if size > CANVAS_INPUT_BYTES as u64 {
        return Err(resource_limit("bytes"));
    }
    let mut bytes = Vec::with_capacity(size as usize + 1);
    // Files may have grown since metadata(), or have no known length.
    file.take(CANVAS_INPUT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Failed to read image file: {e}"))?;
    check_input_size(bytes.len())?;
    Ok(bytes)
}

#[derive(Clone, Copy, PartialEq)]
enum Purpose {
    Canvas,
    Original,
}

async fn remote_image(source: &str, purpose: Purpose) -> Result<(Vec<u8>, String), String> {
    let mut request = reqwest::Client::builder()
        .build()
        .map_err(|e| e.to_string())?
        .get(source);
    if purpose == Purpose::Canvas {
        // Do not let a stalled remote source hold up all local preview work.
        request = request.timeout(Duration::from_secs(30));
    }
    let mut response = request
        .send()
        .await
        .map_err(|_| "Failed to download remote image")?;
    if !response.status().is_success() {
        return Err(format!(
            "Remote image request failed with status {}",
            response.status()
        ));
    }

    let ext = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(extension_from_mime)
        .or_else(|| extension_from_path_like(source))
        .unwrap_or_else(|| "png".to_string());

    if purpose == Purpose::Canvas
        && response
            .content_length()
            .is_some_and(|n| n > CANVAS_INPUT_BYTES as u64)
    {
        return Err(resource_limit("bytes"));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Failed to read remote image body")?
    {
        if purpose == Purpose::Canvas {
            check_input_size(bytes.len().saturating_add(chunk.len()))?;
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok((bytes, ext))
}

async fn resolve(source: &str, purpose: Purpose) -> Result<(Vec<u8>, String), String> {
    if source.starts_with("http://") || source.starts_with("https://") {
        return remote_image(source, purpose).await;
    }
    if purpose == Purpose::Canvas && source.starts_with("data:") {
        let (_, payload) = source.split_once(',').ok_or("Invalid data URL format")?;
        if payload.len() > CANVAS_INPUT_BYTES.div_ceil(3) * 4 {
            return Err(resource_limit("bytes"));
        }
    }

    let source = source.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        if source.starts_with("data:") {
            let (bytes, ext) = parse_data_url(&source)?;
            if purpose == Purpose::Canvas {
                check_input_size(bytes.len())?;
            }
            return Ok((bytes, ext));
        }

        let path = if source.starts_with("file://") {
            PathBuf::from(decode_file_url_path(&source))
        } else if source.starts_with("asset://") {
            decode_asset_url_path(&source)?
        } else {
            PathBuf::from(source)
        };
        let bytes = match purpose {
            Purpose::Canvas => read_canvas_file(&path)?,
            Purpose::Original => std::fs::read(&path)
                .map_err(|e| format!("Failed to read local image source: {e}"))?,
        };
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .map(normalize_extension)
            .unwrap_or_else(|| "png".to_string());
        Ok((bytes, ext))
    })
    .await
    .map_err(|error| format!("Image source task failed: {error}"))?
}

pub(super) async fn resolve_source_bytes(source: &str) -> Result<(Vec<u8>, String), String> {
    resolve(source, Purpose::Original).await
}

pub(crate) async fn resolve_canvas_bytes(source: &str) -> Result<(Vec<u8>, String), String> {
    resolve(source, Purpose::Canvas).await
}

pub(super) fn upload_headers(
    headers: &tauri::http::HeaderMap,
) -> Result<(u32, Option<String>), String> {
    let dimension = headers
        .get("x-max-preview-dimension")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u32>().ok())
        .ok_or("Invalid preview dimension")?
        .clamp(64, 4096);
    let project_id = headers
        .get("x-project-id")
        .map(|value| {
            value
                .to_str()
                .ok()
                .filter(|s| {
                    !s.is_empty()
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                })
                .map(str::to_owned)
                .ok_or("Invalid project identifier")
        })
        .transpose()?;
    Ok((dimension, project_id))
}

pub(super) fn encode_data_url(mime: &str, bytes: &[u8]) -> String {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let mut result = format!("data:{mime};base64,");
    result.reserve_exact(bytes.len().div_ceil(3) * 4);
    STANDARD.encode_string(bytes, &mut result);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upload_headers_keep_the_project_and_reject_paths() {
        let mut headers = tauri::http::HeaderMap::new();
        headers.insert("x-max-preview-dimension", "1024".parse().unwrap());
        assert_eq!(upload_headers(&headers).unwrap(), (1024, None));
        headers.insert("x-project-id", "a123_abc-01".parse().unwrap());
        assert_eq!(
            upload_headers(&headers).unwrap(),
            (1024, Some("a123_abc-01".into()))
        );
        headers.insert("x-project-id", "../foo".parse().unwrap());
        assert!(upload_headers(&headers).is_err());
    }

    #[tokio::test]
    async fn oversized_file_never_reaches_preview_or_fallback_reads() {
        let source = tempfile::NamedTempFile::new().unwrap();
        source
            .as_file()
            .set_len(CANVAS_INPUT_BYTES as u64 + 1)
            .unwrap();
        let path = source.path().to_str().unwrap();
        for url in [
            path.to_owned(),
            url::Url::from_file_path(path).unwrap().to_string(),
        ] {
            assert_eq!(
                resolve_canvas_bytes(&url).await.unwrap_err(),
                "image_resource_limit"
            );
        }
        assert_eq!(
            read_canvas_file(source.path()).unwrap_err(),
            "image_resource_limit"
        );
    }

    #[tokio::test]
    async fn load_image_waits_for_the_slot_and_releases_it_after_a_bad_file() {
        let queue = CanvasImageQueue::new();
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("test.png");
        let path = file.to_str().unwrap().to_owned();
        std::fs::write(&file, b"invalid").unwrap();
        let held = queue.acquire().await.unwrap();
        let read = queue.load_data_url(path.clone());
        tokio::pin!(read);
        tokio::select! {
            biased;
            result = &mut read => panic!("load_image ran before the permit was released: {result:?}"),
            _ = std::future::ready(()) => {}
        }
        drop(held);
        assert!(read.await.unwrap_err().starts_with("image_decode_failed:"));
        assert_eq!(queue.0.available_permits(), 1);
        image::RgbaImage::new(2, 2).save(&file).unwrap();
        let url = queue.load_data_url(path).await.unwrap();
        let (bytes, ext) = resolve_canvas_bytes(&url).await.unwrap();
        assert_eq!(bytes, std::fs::read(file).unwrap());
        assert_eq!(ext, "png");
    }
}
