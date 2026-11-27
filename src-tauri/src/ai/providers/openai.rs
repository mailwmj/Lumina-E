use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::multipart::{Form, Part};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{json, Value};
use std::time::Duration;
use tracing::{info, warn};

use super::image_input::{
    load_reference_image, normalize_openai_reference_image_for_transport,
};
use crate::ai::error::{
    map_reqwest_error, map_upstream_http_error, map_upstream_task_failed, AIError,
};
use crate::ai::{
    build_route_headers, resolve_route_path, strip_origin_if_same, AIProvider, GenerateRequest,
    ManagedImageRequest, ManagedTaskHandle, ManagedTaskPollResult, ManagedTaskSubmission,
};
use crate::managed::{Adapter, ManagedError, ManagedErrorCode, Route};

const DEFAULT_REFERENCE_MAX_BYTES: usize = 12 * 1_024 * 1_024;
pub(crate) const DEFAULT_OPENAI_SYNC_TIMEOUT: Duration = Duration::from_secs(180);
pub(crate) const DEFAULT_OPENAI_ASYNC_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImageSizeMode {
    None,
    StandardBuckets,
    PixelFromRatio,
    Tier,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImageEditFormat {
    Multipart,
    JsonDataUri,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MultipartImageFieldMode {
    BracketWhenMultiple,
    AlwaysBracket,
    AlwaysSingle,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageQualityMode {
    Omit,
    FromResolution,
    Fixed(String),
}

impl Serialize for ImageQualityMode {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Self::Omit => serializer.serialize_str("omit"),
            Self::FromResolution => serializer.serialize_str("from_resolution"),
            Self::Fixed(value) => serializer.serialize_str(value),
        }
    }
}

impl<'de> Deserialize<'de> for ImageQualityMode {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        let trimmed = raw.trim();
        Ok(match trimmed.to_ascii_lowercase().as_str() {
            "" | "omit" | "none" => Self::Omit,
            "from_resolution" => Self::FromResolution,
            _ => Self::Fixed(trimmed.to_string()),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResponseFormatMode {
    Omit,
    Value(String),
}

impl Serialize for ResponseFormatMode {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Self::Omit => serializer.serialize_str("omit"),
            Self::Value(value) => serializer.serialize_str(value),
        }
    }
}

impl<'de> Deserialize<'de> for ResponseFormatMode {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        let trimmed = raw.trim();
        Ok(match trimmed.to_ascii_lowercase().as_str() {
            "" | "omit" | "none" => Self::Omit,
            _ => Self::Value(trimmed.to_string()),
        })
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ImageRequestProfileWire {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<ImageQualityMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_mode: Option<ImageSizeMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_size_tiers: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_ratio: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_format: Option<ResponseFormatMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub async_mode: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_reference_images: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edit_format: Option<ImageEditFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multipart_image_field: Option<MultipartImageFieldMode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageRequestProfile {
    pub quality: ImageQualityMode,
    pub size_mode: ImageSizeMode,
    pub allowed_size_tiers: Vec<String>,
    pub send_ratio: bool,
    pub response_format: ResponseFormatMode,
    pub async_mode: bool,
    pub supports_reference_images: bool,
    pub edit_format: ImageEditFormat,
    pub multipart_image_field: MultipartImageFieldMode,
}

impl ImageRequestProfile {
    pub fn default_for_adapter(adapter: Adapter) -> Self {
        let default_tiers = vec!["1K".to_string(), "2K".to_string(), "4K".to_string()];
        match adapter {
            Adapter::OpenaiImage => Self {
                quality: ImageQualityMode::FromResolution,
                size_mode: ImageSizeMode::StandardBuckets,
                allowed_size_tiers: default_tiers,
                send_ratio: false,
                response_format: ResponseFormatMode::Omit,
                async_mode: false,
                supports_reference_images: true,
                edit_format: ImageEditFormat::Multipart,
                multipart_image_field: MultipartImageFieldMode::BracketWhenMultiple,
            },
            Adapter::OpenaiImageAsync => Self {
                quality: ImageQualityMode::Fixed("high".to_string()),
                size_mode: ImageSizeMode::None,
                allowed_size_tiers: default_tiers,
                send_ratio: true,
                response_format: ResponseFormatMode::Value("url".to_string()),
                async_mode: true,
                supports_reference_images: true,
                edit_format: ImageEditFormat::Multipart,
                multipart_image_field: MultipartImageFieldMode::BracketWhenMultiple,
            },
            Adapter::GeminiImage | Adapter::OpenaiChat => Self {
                quality: ImageQualityMode::Omit,
                size_mode: ImageSizeMode::None,
                allowed_size_tiers: default_tiers,
                send_ratio: false,
                response_format: ResponseFormatMode::Omit,
                async_mode: false,
                supports_reference_images: true,
                edit_format: ImageEditFormat::Multipart,
                multipart_image_field: MultipartImageFieldMode::BracketWhenMultiple,
            },
        }
    }

    pub fn from_route_value(adapter: Adapter, raw: &Value) -> Self {
        let mut profile = Self::default_for_adapter(adapter);
        let wire: ImageRequestProfileWire =
            serde_json::from_value(raw.clone()).unwrap_or_default();
        if let Some(quality) = wire.quality {
            profile.quality = quality;
        }
        if let Some(size_mode) = wire.size_mode {
            profile.size_mode = size_mode;
        }
        if let Some(tiers) = wire.allowed_size_tiers {
            if !tiers.is_empty() {
                profile.allowed_size_tiers = tiers;
            }
        }
        if let Some(send_ratio) = wire.send_ratio {
            profile.send_ratio = send_ratio;
        }
        if let Some(response_format) = wire.response_format {
            profile.response_format = response_format;
        }
        if let Some(async_mode) = wire.async_mode {
            profile.async_mode = async_mode;
        }
        if let Some(supports_reference_images) = wire.supports_reference_images {
            profile.supports_reference_images = supports_reference_images;
        }
        if let Some(edit_format) = wire.edit_format {
            profile.edit_format = edit_format;
        }
        if let Some(multipart_image_field) = wire.multipart_image_field {
            profile.multipart_image_field = multipart_image_field;
        }
        profile
    }

    pub fn resolve_quality(&self, resolution: &str) -> Option<String> {
        match &self.quality {
            ImageQualityMode::Omit => None,
            ImageQualityMode::FromResolution => {
                match resolution.trim().to_ascii_lowercase().as_str() {
                    "1k" | "low" => Some("low".to_string()),
                    "2k" | "medium" => Some("medium".to_string()),
                    "4k" | "high" => Some("high".to_string()),
                    "auto" => Some("auto".to_string()),
                    _ => None,
                }
            }
            ImageQualityMode::Fixed(value) => Some(value.clone()),
        }
    }

    pub fn resolve_size(&self, resolution: &str, aspect_ratio: &str) -> Option<String> {
        match self.size_mode {
            ImageSizeMode::None => None,
            ImageSizeMode::StandardBuckets => {
                Some(resolve_standard_bucket_size(aspect_ratio).to_string())
            }
            ImageSizeMode::PixelFromRatio => {
                Some(resolve_pixel_image_size(resolution, aspect_ratio))
            }
            ImageSizeMode::Tier => {
                let normalized = resolution.trim().to_ascii_uppercase();
                self.allowed_size_tiers
                    .iter()
                    .find(|tier| tier.trim().eq_ignore_ascii_case(&normalized))
                    .map(|tier| tier.trim().to_ascii_uppercase())
            }
        }
    }

    pub fn resolve_response_format(&self) -> Option<&str> {
        match &self.response_format {
            ResponseFormatMode::Omit => None,
            ResponseFormatMode::Value(value) => Some(value.as_str()),
        }
    }

    pub fn resolve_multipart_image_field(&self, total_refs: usize) -> &'static str {
        match self.multipart_image_field {
            MultipartImageFieldMode::BracketWhenMultiple => {
                if total_refs > 1 {
                    "image[]"
                } else {
                    "image"
                }
            }
            MultipartImageFieldMode::AlwaysBracket => "image[]",
            MultipartImageFieldMode::AlwaysSingle => "image",
        }
    }
}

fn resolve_standard_bucket_size(aspect_ratio: &str) -> &'static str {
    let mut parts = aspect_ratio.split(':');
    let width = parts.next().and_then(|value| value.parse::<f64>().ok());
    let height = parts.next().and_then(|value| value.parse::<f64>().ok());

    match (width, height) {
        (Some(width), Some(height)) if width > height => "1536x1024",
        (Some(width), Some(height)) if width < height => "1024x1536",
        _ => "1024x1024",
    }
}

fn resolve_pixel_image_size(resolution: &str, aspect_ratio: &str) -> String {
    let normalized_resolution = resolution.trim().to_ascii_lowercase();
    if let Some((width, height)) = normalized_resolution.split_once('x') {
        if width.parse::<u32>().is_ok_and(|value| value > 0)
            && height.parse::<u32>().is_ok_and(|value| value > 0)
        {
            return normalized_resolution;
        }
    }

    let long_edge = match normalized_resolution.as_str() {
        "2k" => 2_048_u32,
        "4k" => 4_096_u32,
        _ => 1_024_u32,
    };
    let mut parts = aspect_ratio.split(':');
    let width_ratio = parts.next().and_then(|value| value.parse::<f64>().ok());
    let height_ratio = parts.next().and_then(|value| value.parse::<f64>().ok());

    match (width_ratio, height_ratio) {
        (Some(width), Some(height)) if width > 0.0 && height > 0.0 && width > height => {
            let output_height = (f64::from(long_edge) * height / width).round() as u32;
            format!("{}x{}", long_edge, output_height.max(1))
        }
        (Some(width), Some(height)) if width > 0.0 && height > 0.0 && width < height => {
            let output_width = (f64::from(long_edge) * width / height).round() as u32;
            format!("{}x{}", output_width.max(1), long_edge)
        }
        _ => format!("{}x{}", long_edge, long_edge),
    }
}

pub(crate) fn build_profile_generation_body(
    profile: &ImageRequestProfile,
    upstream_model_id: &str,
    prompt: &str,
    aspect_ratio: &str,
    resolution: &str,
) -> Value {
    let mut body = json!({
        "model": upstream_model_id,
        "prompt": prompt,
        "n": 1,
    });
    if profile.send_ratio {
        body["ratio"] = Value::String(aspect_ratio.to_string());
    }
    if let Some(size) = profile.resolve_size(resolution, aspect_ratio) {
        body["size"] = Value::String(size);
    }
    if let Some(quality) = profile.resolve_quality(resolution) {
        body["quality"] = Value::String(quality);
    }
    if let Some(response_format) = profile.resolve_response_format() {
        body["response_format"] = Value::String(response_format.to_string());
    }
    if profile.async_mode {
        body["async"] = Value::Bool(true);
    }
    body
}

pub(crate) fn build_profile_edit_text_fields(
    profile: &ImageRequestProfile,
    upstream_model_id: &str,
    prompt: &str,
    aspect_ratio: &str,
    resolution: &str,
) -> Vec<(String, String)> {
    let mut fields = vec![
        ("model".to_string(), upstream_model_id.to_string()),
        ("prompt".to_string(), prompt.to_string()),
        ("n".to_string(), "1".to_string()),
    ];
    if profile.send_ratio {
        fields.push(("ratio".to_string(), aspect_ratio.to_string()));
    }
    if let Some(response_format) = profile.resolve_response_format() {
        fields.push(("response_format".to_string(), response_format.to_string()));
    }
    if profile.async_mode {
        fields.push(("async".to_string(), "true".to_string()));
    }
    if let Some(size) = profile.resolve_size(resolution, aspect_ratio) {
        fields.push(("size".to_string(), size));
    }
    if let Some(quality) = profile.resolve_quality(resolution) {
        fields.push(("quality".to_string(), quality));
    }
    fields
}

fn response_base64_source(base64_data: &str, mime_type: &str) -> Option<String> {
    let base64_data = base64_data.trim();
    if base64_data.is_empty() {
        return None;
    }
    if base64_data.starts_with("data:") {
        return Some(base64_data.to_string());
    }
    Some(format!("data:{};base64,{}", mime_type, base64_data))
}

fn response_image_source_from_value(
    value: Option<&Value>,
    fallback_mime_type: &str,
) -> Option<String> {
    match value? {
        Value::Array(items) => items
            .iter()
            .find_map(|item| response_image_source_from_value(Some(item), fallback_mime_type)),
        Value::Object(object) => {
            let mime_type = ["media_type", "mime_type", "mimeType", "content_type"]
                .into_iter()
                .filter_map(|key| object.get(key).and_then(Value::as_str))
                .find(|value| value.starts_with("image/"))
                .unwrap_or(fallback_mime_type);

            for key in [
                "url",
                "final_url",
                "preview_url",
                "image_url",
                "download_url",
                "signed_url",
                "output_url",
            ] {
                if let Some(source) = object
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    if source.starts_with("data:")
                        || source.starts_with("http://")
                        || source.starts_with("https://")
                        || source.starts_with('/')
                    {
                        return Some(source.to_string());
                    }
                }
                if let Some(source) = response_image_source_from_value(object.get(key), mime_type) {
                    return Some(source);
                }
            }

            for key in ["b64_json", "base64", "image_base64"] {
                if let Some(base64_data) = object.get(key).and_then(Value::as_str) {
                    if let Some(source) = response_base64_source(base64_data, mime_type) {
                        return Some(source);
                    }
                }
            }

            for key in ["image", "result", "output", "response", "data", "images"] {
                if let Some(source) = response_image_source_from_value(object.get(key), mime_type) {
                    return Some(source);
                }
            }

            None
        }
        Value::String(source) => {
            let source = source.trim();
            (source.starts_with("data:")
                || source.starts_with("http://")
                || source.starts_with("https://")
                || source.starts_with('/'))
            .then(|| source.to_string())
        }
        _ => None,
    }
}

pub(crate) fn response_image_source(body: &Value) -> Option<String> {
    let mime_type = [
        "/data/0/media_type",
        "/data/0/mime_type",
        "/data/0/mimeType",
        "/data/0/image/media_type",
        "/data/0/image/mime_type",
    ]
    .into_iter()
    .filter_map(|pointer| body.pointer(pointer).and_then(Value::as_str))
    .find(|value| value.starts_with("image/"))
    .unwrap_or("image/png");

    for pointer in [
        "/data/0",
        "/assets/0/signed_url",
        "/assets/0/download_url",
        "/assets/0/url",
        "/final_url",
        "/preview_url",
        "/images/0",
        "/result",
        "/output",
        "/response",
        "/image",
    ] {
        if let Some(source) = response_image_source_from_value(body.pointer(pointer), mime_type) {
            return Some(source);
        }
    }

    for pointer in [
        "/data/0/url",
        "/image_url",
        "/url",
        "/download_url",
        "/output_url",
        "/output/url",
    ] {
        if let Some(source) = response_image_source_from_value(body.pointer(pointer), mime_type) {
            return Some(source);
        }
    }

    for pointer in ["/b64_json", "/base64", "/image_base64"] {
        if let Some(base64_data) = body.pointer(pointer).and_then(Value::as_str) {
            return response_base64_source(base64_data, mime_type);
        }
    }

    None
}

fn response_task_id(body: &Value) -> Option<String> {
    ["task_id", "id", "request_id"]
        .into_iter()
        .filter_map(|key| body.get(key).and_then(Value::as_str))
        .map(str::trim)
        .find(|value| !value.is_empty())
        .map(str::to_string)
}

fn task_status_path(route: &Route, body: &Value) -> Option<String> {
    body.get("status_url")
        .or_else(|| body.get("poll_url"))
        .and_then(Value::as_str)
        .and_then(|raw| strip_origin_if_same(&route.base_url, raw))
}

fn task_result_path(route: &Route, body: &Value) -> Option<String> {
    body.get("result_url")
        .and_then(Value::as_str)
        .and_then(|raw| strip_origin_if_same(&route.base_url, raw))
}

pub(crate) fn build_upstream_client(timeout: Duration) -> Result<Client, ManagedError> {
    Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| ManagedError::retryable(ManagedErrorCode::UpstreamError))
}

async fn build_edit_multipart_form(
    client: &Client,
    profile: &ImageRequestProfile,
    upstream_model_id: &str,
    request: &ManagedImageRequest,
) -> Result<Form, ManagedError> {
    let mut form = Form::new();
    for (name, value) in build_profile_edit_text_fields(
        profile,
        upstream_model_id,
        &request.prompt,
        &request.aspect_ratio,
        &request.resolution,
    ) {
        form = form.text(name, value);
    }

    let total_refs = request.reference_images.len();
    let image_field = profile.resolve_multipart_image_field(total_refs);
    for (index, source) in request.reference_images.iter().enumerate() {
        let image = load_reference_image(client, source)
            .await
            .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::InvalidInput))?;
        let normalized =
            normalize_openai_reference_image_for_transport(image, DEFAULT_REFERENCE_MAX_BYTES)
                .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::InvalidInput))?;
        let image = normalized.image;
        let part = Part::bytes(image.bytes)
            .file_name(format!("reference-{}.{}", index + 1, image.extension))
            .mime_str(&image.mime_type)
            .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::InvalidInput))?;
        form = form.part(image_field, part);
    }

    Ok(form)
}

async fn build_edit_json_body(
    client: &Client,
    profile: &ImageRequestProfile,
    upstream_model_id: &str,
    request: &ManagedImageRequest,
) -> Result<Value, ManagedError> {
    let mut body = build_profile_generation_body(
        profile,
        upstream_model_id,
        &request.prompt,
        &request.aspect_ratio,
        &request.resolution,
    );
    let mut images = Vec::with_capacity(request.reference_images.len());
    for source in &request.reference_images {
        let image = load_reference_image(client, source)
            .await
            .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::InvalidInput))?;
        let image =
            normalize_openai_reference_image_for_transport(image, DEFAULT_REFERENCE_MAX_BYTES)
                .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::InvalidInput))?
                .image;
        images.push(json!({
            "image_url": format!(
                "data:{};base64,{}",
                image.mime_type,
                STANDARD.encode(image.bytes)
            ),
        }));
    }
    body["images"] = Value::Array(images);
    Ok(body)
}

pub(crate) async fn submit_managed_openai_image(
    client: &Client,
    route: &Route,
    request: &ManagedImageRequest,
) -> Result<ManagedTaskSubmission, ManagedError> {
    let profile = ImageRequestProfile::from_route_value(route.adapter, &route.request_profile);
    let has_reference_images = !request.reference_images.is_empty();

    if has_reference_images && !profile.supports_reference_images {
        warn!(
            job_id = request.job_id.as_str(),
            stage = "submit",
            code = ManagedErrorCode::InvalidInput.as_str(),
            "reference images rejected by request profile"
        );
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    }

    let endpoint_path = if has_reference_images {
        "images/edits"
    } else {
        "images/generations"
    };
    let endpoint = resolve_route_path(&route.base_url, endpoint_path)?;
    let headers = build_route_headers(route)?;

    let response = if has_reference_images && profile.edit_format == ImageEditFormat::JsonDataUri {
        let body =
            build_edit_json_body(client, &profile, &route.upstream_model_id, request).await?;
        client
            .post(endpoint)
            .headers(headers)
            .json(&body)
            .send()
            .await
    } else if has_reference_images {
        let form =
            build_edit_multipart_form(client, &profile, &route.upstream_model_id, request).await?;
        client
            .post(endpoint)
            .headers(headers)
            .multipart(form)
            .send()
            .await
    } else {
        let body = build_profile_generation_body(
            &profile,
            &route.upstream_model_id,
            &request.prompt,
            &request.aspect_ratio,
            &request.resolution,
        );
        client
            .post(endpoint)
            .headers(headers)
            .json(&body)
            .send()
            .await
    }
    .map_err(|error| {
        let mapped = map_reqwest_error(&error);
        warn!(
            job_id = request.job_id.as_str(),
            stage = "submit",
            code = mapped.code.as_str(),
            "upstream image submit transport error"
        );
        mapped
    })?;

    let status = response.status();
    let raw = response.text().await.map_err(|error| {
        let mapped = map_reqwest_error(&error);
        warn!(
            job_id = request.job_id.as_str(),
            stage = "submit",
            http_status = status.as_u16(),
            code = mapped.code.as_str(),
            "upstream image submit body read error"
        );
        mapped
    })?;
    let parsed_body = serde_json::from_str::<Value>(&raw).ok();

    if !status.is_success() {
        let mapped = map_upstream_http_error(status, parsed_body.as_ref(), false);
        warn!(
            job_id = request.job_id.as_str(),
            stage = "submit",
            http_status = status.as_u16(),
            code = mapped.code.as_str(),
            "upstream image submit failed"
        );
        return Err(mapped);
    }

    let body = parsed_body.ok_or_else(|| {
        let mapped = ManagedError::retryable(ManagedErrorCode::UpstreamError);
        warn!(
            job_id = request.job_id.as_str(),
            stage = "submit",
            http_status = status.as_u16(),
            code = mapped.code.as_str(),
            "upstream image submit returned invalid json"
        );
        mapped
    })?;

    info!(
        job_id = request.job_id.as_str(),
        stage = "submit",
        http_status = status.as_u16(),
        "upstream image submit accepted"
    );

    if status == StatusCode::ACCEPTED {
        let task_id = response_task_id(&body).ok_or_else(|| {
            ManagedError::retryable(ManagedErrorCode::UpstreamError)
        })?;
        return Ok(ManagedTaskSubmission::Queued(ManagedTaskHandle {
            task_id,
            status_path: task_status_path(route, &body),
            result_path: task_result_path(route, &body),
        }));
    }

    if let Some(image_source) = response_image_source(&body) {
        return Ok(ManagedTaskSubmission::Succeeded(image_source));
    }

    if route.adapter == Adapter::OpenaiImageAsync {
        if let Some(task_id) = response_task_id(&body) {
            return Ok(ManagedTaskSubmission::Queued(ManagedTaskHandle {
                task_id,
                status_path: task_status_path(route, &body),
                result_path: task_result_path(route, &body),
            }));
        }
    }

    Err(ManagedError::retryable(ManagedErrorCode::UpstreamError))
}

async fn fetch_task_result_image(
    client: &Client,
    route: &Route,
    job_id: &str,
    result_path: &str,
) -> Result<Option<String>, ManagedError> {
    let endpoint = resolve_route_path(&route.base_url, result_path)?;
    let headers = build_route_headers(route)?;
    let response = client
        .get(endpoint)
        .headers(headers)
        .send()
        .await
        .map_err(|error| {
            let mapped = map_reqwest_error(&error);
            warn!(
                job_id = job_id,
                stage = "poll_result",
                code = mapped.code.as_str(),
                "upstream image task result transport error"
            );
            mapped
        })?;

    let status = response.status();
    let raw = response.text().await.map_err(|error| {
        let mapped = map_reqwest_error(&error);
        warn!(
            job_id = job_id,
            stage = "poll_result",
            http_status = status.as_u16(),
            code = mapped.code.as_str(),
            "upstream image task result read error"
        );
        mapped
    })?;
    let parsed_body = serde_json::from_str::<Value>(&raw).ok();

    if !status.is_success() {
        let mapped = map_upstream_http_error(status, parsed_body.as_ref(), true);
        warn!(
            job_id = job_id,
            stage = "poll_result",
            http_status = status.as_u16(),
            code = mapped.code.as_str(),
            "upstream image task result failed"
        );
        return Err(mapped);
    }

    let body = parsed_body.ok_or_else(|| ManagedError::retryable(ManagedErrorCode::UpstreamError))?;
    Ok(response_image_source(&body))
}

pub(crate) async fn poll_managed_openai_image(
    client: &Client,
    route: &Route,
    job_id: &str,
    handle: &ManagedTaskHandle,
) -> Result<ManagedTaskPollResult, ManagedError> {
    if route.adapter != Adapter::OpenaiImageAsync {
        return Err(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
    }

    let endpoint = match handle.status_path.as_deref() {
        Some(path) => resolve_route_path(&route.base_url, path)?,
        None => resolve_route_path(
            &route.base_url,
            &format!("images/{}", urlencoding::encode(handle.task_id.as_str())),
        )?,
    };
    let headers = build_route_headers(route)?;

    let response = client
        .get(endpoint)
        .headers(headers)
        .send()
        .await
        .map_err(|error| {
            let mapped = map_reqwest_error(&error);
            warn!(
                job_id = job_id,
                stage = "poll",
                code = mapped.code.as_str(),
                "upstream image poll transport error"
            );
            mapped
        })?;

    let status = response.status();
    let raw = response.text().await.map_err(|error| {
        let mapped = map_reqwest_error(&error);
        warn!(
            job_id = job_id,
            stage = "poll",
            http_status = status.as_u16(),
            code = mapped.code.as_str(),
            "upstream image poll read error"
        );
        mapped
    })?;
    let parsed_body = serde_json::from_str::<Value>(&raw).ok();

    if !status.is_success() {
        let mapped = map_upstream_http_error(status, parsed_body.as_ref(), true);
        warn!(
            job_id = job_id,
            stage = "poll",
            http_status = status.as_u16(),
            code = mapped.code.as_str(),
            "upstream image poll failed"
        );
        return Err(mapped);
    }

    let body = parsed_body.ok_or_else(|| {
        let mapped = ManagedError::retryable(ManagedErrorCode::UpstreamError);
        warn!(
            job_id = job_id,
            stage = "poll",
            http_status = status.as_u16(),
            code = mapped.code.as_str(),
            "upstream image poll invalid json"
        );
        mapped
    })?;

    let task_status = body
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_ascii_lowercase();

    info!(
        job_id = job_id,
        stage = "poll",
        http_status = status.as_u16(),
        "upstream image poll responded"
    );

    match task_status.as_str() {
        "queued" | "dispatching" | "running" | "pending_confirmation" => {
            Ok(ManagedTaskPollResult::Running)
        }
        "uncertain" | "client_disconnected" => Ok(response_image_source(&body)
            .map(ManagedTaskPollResult::Succeeded)
            .unwrap_or(ManagedTaskPollResult::Running)),
        "success" | "succeeded" | "completed" => {
            let image = match response_image_source(&body) {
                Some(source) => Some(source),
                None => match handle.result_path.as_deref() {
                    Some(result_path) => {
                        fetch_task_result_image(client, route, job_id, result_path).await?
                    }
                    None => None,
                },
            };
            image.map(ManagedTaskPollResult::Succeeded).ok_or_else(|| {
                ManagedError::non_retryable(ManagedErrorCode::UpstreamError)
            })
        }
        "failed" | "cancelled" | "canceled" => {
            let mapped = map_upstream_task_failed(Some(&body));
            warn!(
                job_id = job_id,
                stage = "poll",
                http_status = status.as_u16(),
                code = mapped.code.as_str(),
                "upstream image task failed"
            );
            Ok(ManagedTaskPollResult::Failed(mapped))
        }
        _ => Ok(ManagedTaskPollResult::Running),
    }
}

/// Legacy provider stub retained solely so the untouched provider registry in `providers/mod.rs`
/// continues to compile until L6 deletes legacy provider registration.
pub struct OpenAiProvider {
    provider_id: &'static str,
    resumable: bool,
}

impl OpenAiProvider {
    pub fn new() -> Self {
        Self::ai_media()
    }

    pub fn ai_media() -> Self {
        Self {
            provider_id: "ai-media",
            resumable: true,
        }
    }

    pub fn chaomo() -> Self {
        Self {
            provider_id: "chaomo",
            resumable: true,
        }
    }

    pub fn legacy() -> Self {
        Self {
            provider_id: "openai",
            resumable: false,
        }
    }

    pub fn fhl() -> Self {
        Self {
            provider_id: "fhl",
            resumable: false,
        }
    }
}

impl Default for OpenAiProvider {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait::async_trait]
impl AIProvider for OpenAiProvider {
    fn name(&self) -> &str {
        self.provider_id
    }

    fn supports_model(&self, _model: &str) -> bool {
        false
    }

    fn supports_task_resume(&self) -> bool {
        self.resumable
    }

    async fn generate(&self, _request: GenerateRequest) -> Result<String, AIError> {
        Err(AIError::Provider(
            "Direct provider calls are disabled in managed mode".to_string(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::managed::{AuthType, Secret};
    use image::{DynamicImage, ImageFormat};
    use std::io::Cursor;
    use tokio::net::TcpListener;
    use url::Url;

    fn sample_png_data_url() -> String {
        let mut out = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(4, 4)
            .write_to(&mut out, ImageFormat::Png)
            .unwrap();
        format!("data:image/png;base64,{}", STANDARD.encode(out.into_inner()))
    }

    fn make_route(
        base_url: &str,
        adapter: Adapter,
        auth: AuthType,
        api_key: &str,
        upstream_model_id: &str,
        extra_headers: Vec<(&str, &str)>,
        request_profile: Value,
    ) -> Route {
        Route {
            revision: "rev-1".to_string(),
            adapter,
            base_url: Url::parse(base_url).unwrap(),
            auth,
            api_key: Secret::new(api_key),
            upstream_model_id: upstream_model_id.to_string(),
            extra_headers: extra_headers
                .into_iter()
                .map(|(k, v)| (k.to_string(), Secret::new(v)))
                .collect(),
            request_profile,
        }
    }

    #[test]
    fn profile_ignores_unknown_fields_and_applies_adapter_defaults() {
        let raw = json!({
            "quality": "omit",
            "unknown_future_flag": true,
            "nested_unknown": { "a": 1 }
        });
        let async_profile = ImageRequestProfile::from_route_value(Adapter::OpenaiImageAsync, &raw);
        assert_eq!(async_profile.quality, ImageQualityMode::Omit);
        assert_eq!(async_profile.size_mode, ImageSizeMode::None);
        assert!(async_profile.send_ratio);
        assert_eq!(
            async_profile.response_format,
            ResponseFormatMode::Value("url".to_string())
        );
        assert!(async_profile.async_mode);
        assert!(async_profile.supports_reference_images);

        let sync_profile = ImageRequestProfile::from_route_value(Adapter::OpenaiImage, &json!({}));
        assert_eq!(sync_profile.quality, ImageQualityMode::FromResolution);
        assert_eq!(sync_profile.size_mode, ImageSizeMode::StandardBuckets);
        assert!(!sync_profile.send_ratio);
        assert_eq!(sync_profile.response_format, ResponseFormatMode::Omit);
        assert!(!sync_profile.async_mode);
    }

    #[test]
    fn profile_matrix_produces_exact_bodies_for_all_codename_archetypes() {
        // Archetype 1: Async dialect with quality=high, fixed tier (upstream-model-a, e..g, i..p)
        let p_async_high = ImageRequestProfile::from_route_value(
            Adapter::OpenaiImageAsync,
            &json!({
                "quality": "high",
                "size_mode": "none",
                "send_ratio": true,
                "response_format": "url",
                "async_mode": true,
                "supports_reference_images": true
            }),
        );
        let body = build_profile_generation_body(
            &p_async_high,
            "upstream-model-a",
            "prompt",
            "16:9",
            "4K",
        );
        assert_eq!(
            body,
            json!({
                "model": "upstream-model-a",
                "prompt": "prompt",
                "n": 1,
                "ratio": "16:9",
                "quality": "high",
                "response_format": "url",
                "async": true
            })
        );

        // Archetype 2: Async dialect with quality=omit, no references (upstream-model-b..d)
        let p_async_no_ref = ImageRequestProfile::from_route_value(
            Adapter::OpenaiImageAsync,
            &json!({
                "quality": "omit",
                "size_mode": "none",
                "send_ratio": true,
                "response_format": "url",
                "async_mode": true,
                "supports_reference_images": false
            }),
        );
        let body = build_profile_generation_body(
            &p_async_no_ref,
            "upstream-model-b",
            "prompt",
            "1:1",
            "1K",
        );
        assert_eq!(
            body,
            json!({
                "model": "upstream-model-b",
                "prompt": "prompt",
                "n": 1,
                "ratio": "1:1",
                "response_format": "url",
                "async": true
            })
        );
        assert!(!p_async_no_ref.supports_reference_images);

        // Archetype 3: Async dialect with tier size (upstream-model-s)
        let p_async_tier = ImageRequestProfile::from_route_value(
            Adapter::OpenaiImageAsync,
            &json!({
                "quality": "high",
                "size_mode": "tier",
                "allowed_size_tiers": ["512", "1K", "2K", "4K"],
                "send_ratio": true,
                "response_format": "url",
                "async_mode": true
            }),
        );
        let body = build_profile_generation_body(
            &p_async_tier,
            "upstream-model-s",
            "prompt",
            "3:4",
            "512",
        );
        assert_eq!(body["size"], "512");
        assert_eq!(body["ratio"], "3:4");

        // Archetype 4: Pixel-from-ratio JSON edit profile (upstream-model-q)
        let p_pixel = ImageRequestProfile::from_route_value(
            Adapter::OpenaiImageAsync,
            &json!({
                "quality": "from_resolution",
                "size_mode": "pixel_from_ratio",
                "send_ratio": false,
                "response_format": "b64_json",
                "async_mode": true,
                "edit_format": "json_data_uri"
            }),
        );
        let body = build_profile_generation_body(
            &p_pixel,
            "upstream-model-q",
            "prompt",
            "4:3",
            "4K",
        );
        assert_eq!(
            body,
            json!({
                "model": "upstream-model-q",
                "prompt": "prompt",
                "n": 1,
                "size": "4096x3072",
                "quality": "high",
                "response_format": "b64_json",
                "async": true
            })
        );

        // Archetype 5: Standard OpenAI sync profile (upstream-model-r)
        let p_sync = ImageRequestProfile::from_route_value(Adapter::OpenaiImage, &json!({}));
        let body = build_profile_generation_body(
            &p_sync,
            "upstream-model-r",
            "prompt",
            "16:9",
            "2K",
        );
        assert_eq!(
            body,
            json!({
                "model": "upstream-model-r",
                "prompt": "prompt",
                "n": 1,
                "size": "1536x1024",
                "quality": "medium"
            })
        );
    }

    #[tokio::test]
    async fn submits_and_polls_async_route_with_custom_auth_and_strips_origin_from_handle() {
        let mut server = mockito::Server::new_async().await;
        let sentinel_key = "test-key-SENTINEL-openai-111";
        let sentinel_extra = "test-hdr-SENTINEL-extra-222";

        let submit_mock = server
            .mock("POST", "/v1/images/generations")
            .match_header("x-api-key", sentinel_key)
            .match_header("x-tenant", sentinel_extra)
            .match_body(mockito::Matcher::PartialJson(json!({
                "model": "upstream-model-a",
                "prompt": "a red apple",
                "ratio": "1:1",
                "n": 1,
                "response_format": "url",
                "async": true
            })))
            .with_status(202)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "id": "task-1234567890a-12345678",
                    "task_id": "task-1234567890a-12345678",
                    "object": "image.task",
                    "status": "running",
                    "status_url": format!("{}/v1/images/task-1234567890a-12345678", server.url())
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let poll_running = server
            .mock("GET", "/v1/images/task-1234567890a-12345678")
            .match_header("x-api-key", sentinel_key)
            .match_header("x-tenant", sentinel_extra)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(r#"{"id":"task-1234567890a-12345678","status":"running"}"#)
            .expect(1)
            .create_async()
            .await;

        let poll_done = server
            .mock("GET", "/v1/images/task-1234567890a-12345678")
            .match_header("x-api-key", sentinel_key)
            .match_header("x-tenant", sentinel_extra)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "id": "task-1234567890a-12345678",
                    "status": "completed",
                    "data": [{ "url": "https://upstream.invalid/_image-proxy/v1/image-result/abc" }]
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let route = make_route(
            &format!("{}/v1", server.url()),
            Adapter::OpenaiImageAsync,
            AuthType::XApiKey,
            sentinel_key,
            "upstream-model-a",
            vec![("x-tenant", sentinel_extra)],
            json!({ "quality": "omit" }),
        );
        let client = build_upstream_client(Duration::from_secs(10)).unwrap();
        let req = ManagedImageRequest {
            job_id: "job-1".to_string(),
            prompt: "a red apple".to_string(),
            aspect_ratio: "1:1".to_string(),
            resolution: "1K".to_string(),
            reference_images: vec![],
            extra_params: None,
        };

        let submission = submit_managed_openai_image(&client, &route, &req)
            .await
            .unwrap();
        let handle = match submission {
            ManagedTaskSubmission::Queued(handle) => handle,
            ManagedTaskSubmission::Succeeded(_) => panic!("expected queued handle"),
        };
        assert_eq!(handle.task_id, "task-1234567890a-12345678");
        assert_eq!(
            handle.status_path.as_deref(),
            Some("/v1/images/task-1234567890a-12345678")
        );
        assert!(!handle.status_path.as_deref().unwrap().contains("http"));

        assert!(matches!(
            poll_managed_openai_image(&client, &route, "job-1", &handle)
                .await
                .unwrap(),
            ManagedTaskPollResult::Running
        ));
        assert!(matches!(
            poll_managed_openai_image(&client, &route, "job-1", &handle)
                .await
                .unwrap(),
            ManagedTaskPollResult::Succeeded(url)
                if url == "https://upstream.invalid/_image-proxy/v1/image-result/abc"
        ));

        submit_mock.assert_async().await;
        poll_running.assert_async().await;
        poll_done.assert_async().await;
    }

    #[tokio::test]
    async fn rejects_reference_images_when_profile_disables_edits() {
        let route = make_route(
            "https://upstream.invalid/v1",
            Adapter::OpenaiImageAsync,
            AuthType::Bearer,
            "test-key-SENTINEL-noedit",
            "upstream-model-b",
            vec![],
            json!({ "supports_reference_images": false }),
        );
        let client = build_upstream_client(Duration::from_secs(5)).unwrap();
        let req = ManagedImageRequest {
            job_id: "job-noedit".to_string(),
            prompt: "edit".to_string(),
            aspect_ratio: "1:1".to_string(),
            resolution: "1K".to_string(),
            reference_images: vec![sample_png_data_url()],
            extra_params: None,
        };
        let err = submit_managed_openai_image(&client, &route, &req)
            .await
            .unwrap_err();
        assert_eq!(err, ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    }

    #[tokio::test]
    async fn timeout_maps_to_upstream_timeout() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let _stalled_server = tokio::spawn(async move {
            let (_socket, _) = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let route = make_route(
            &format!("http://{addr}/v1"),
            Adapter::OpenaiImage,
            AuthType::Bearer,
            "test-key-SENTINEL-timeout",
            "upstream-model-r",
            vec![],
            json!({}),
        );
        let client = build_upstream_client(Duration::from_millis(80)).unwrap();
        let req = ManagedImageRequest {
            job_id: "job-timeout".to_string(),
            prompt: "apple".to_string(),
            aspect_ratio: "1:1".to_string(),
            resolution: "1K".to_string(),
            reference_images: vec![],
            extra_params: None,
        };
        let err = submit_managed_openai_image(&client, &route, &req)
            .await
            .unwrap_err();
        assert_eq!(err, ManagedError::retryable(ManagedErrorCode::UpstreamTimeout));
    }
}
