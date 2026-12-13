use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::multipart::{Form, Part};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::Duration;
use tracing::{info, warn};
use url::Url;

use super::image_input::{
    load_reference_image, normalize_openai_reference_image_for_transport,
};
use crate::ai::error::{
    map_reqwest_error, map_upstream_http_error, map_upstream_task_failed,
};
use crate::ai::{
    build_route_headers, resolve_route_path, strip_origin_if_same, ManagedImageRequest,
    ManagedTaskHandle, ManagedTaskPollResult, ManagedTaskSubmission,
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
    ResolutionTable,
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
    FirstSingleRestBracket,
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
    pub size_table: Option<BTreeMap<String, BTreeMap<String, String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_size_tiers: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_ratio: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_format: Option<ResponseFormatMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_format: Option<ResponseFormatMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<ResponseFormatMode>,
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
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub size_table: BTreeMap<String, BTreeMap<String, String>>,
    pub allowed_size_tiers: Vec<String>,
    pub send_ratio: bool,
    pub response_format: ResponseFormatMode,
    pub output_format: ResponseFormatMode,
    pub background: ResponseFormatMode,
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
                size_table: BTreeMap::new(),
                allowed_size_tiers: default_tiers,
                send_ratio: false,
                response_format: ResponseFormatMode::Omit,
                output_format: ResponseFormatMode::Omit,
                background: ResponseFormatMode::Omit,
                async_mode: false,
                supports_reference_images: true,
                edit_format: ImageEditFormat::Multipart,
                multipart_image_field: MultipartImageFieldMode::BracketWhenMultiple,
            },
            Adapter::OpenaiImageAsync => Self {
                quality: ImageQualityMode::Fixed("high".to_string()),
                size_mode: ImageSizeMode::None,
                size_table: BTreeMap::new(),
                allowed_size_tiers: default_tiers,
                send_ratio: true,
                response_format: ResponseFormatMode::Value("url".to_string()),
                output_format: ResponseFormatMode::Omit,
                background: ResponseFormatMode::Omit,
                async_mode: true,
                supports_reference_images: true,
                edit_format: ImageEditFormat::Multipart,
                multipart_image_field: MultipartImageFieldMode::BracketWhenMultiple,
            },
            Adapter::GeminiImage | Adapter::OpenaiChat => Self {
                quality: ImageQualityMode::Omit,
                size_mode: ImageSizeMode::None,
                size_table: BTreeMap::new(),
                allowed_size_tiers: default_tiers,
                send_ratio: false,
                response_format: ResponseFormatMode::Omit,
                output_format: ResponseFormatMode::Omit,
                background: ResponseFormatMode::Omit,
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
        if let Some(size_table) = wire.size_table {
            profile.size_table = size_table
                .into_iter()
                .map(|(res, ratios)| {
                    let normalized_ratios = ratios
                        .into_iter()
                        .map(|(ratio, size)| (ratio.trim().to_ascii_lowercase(), size.trim().to_string()))
                        .collect();
                    (res.trim().to_ascii_uppercase(), normalized_ratios)
                })
                .collect();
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
        if let Some(output_format) = wire.output_format {
            profile.output_format = output_format;
        }
        if let Some(background) = wire.background {
            profile.background = background;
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
            ImageSizeMode::ResolutionTable => {
                let normalized_res = resolution.trim().to_ascii_uppercase();
                if normalized_res.contains('X') {
                    return Some(resolve_pixel_image_size(resolution, aspect_ratio));
                }
                let normalized_ratio = aspect_ratio.trim().to_ascii_lowercase();
                if let Some(mapped) = self
                    .size_table
                    .get(&normalized_res)
                    .and_then(|ratios| ratios.get(&normalized_ratio))
                {
                    return Some(mapped.clone());
                }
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

    pub fn resolve_background(&self, enabled: bool) -> Option<&str> {
        match (enabled, &self.background) {
            (true, ResponseFormatMode::Value(value)) => Some(value),
            _ => None,
        }
    }

    pub fn resolve_output_format(&self) -> Option<&str> {
        match &self.output_format {
            ResponseFormatMode::Omit => None,
            ResponseFormatMode::Value(value) => Some(value.as_str()),
        }
    }

    pub fn resolve_multipart_image_field_at(&self, index: usize, total_refs: usize) -> &'static str {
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
            MultipartImageFieldMode::FirstSingleRestBracket => {
                if index == 0 {
                    "image"
                } else {
                    "image[]"
                }
            }
        }
    }

    #[allow(dead_code)]
    pub fn resolve_multipart_image_field(&self, total_refs: usize) -> &'static str {
        self.resolve_multipart_image_field_at(0, total_refs)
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
    transparent_background: bool,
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
    if let Some(output_format) = profile.resolve_output_format() {
        body["output_format"] = Value::String(output_format.to_string());
    }
    if let Some(background) = profile.resolve_background(transparent_background) {
        body["background"] = Value::String(background.to_string());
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
    transparent_background: bool,
) -> Vec<(String, String)> {
    let mut fields = vec![
        ("model".to_string(), upstream_model_id.to_string()),
        ("prompt".to_string(), prompt.to_string()),
        ("n".to_string(), "1".to_string()),
    ];
    if profile.send_ratio {
        fields.push(("ratio".to_string(), aspect_ratio.to_string()));
    }
    if let Some(output_format) = profile.resolve_output_format() {
        fields.push(("output_format".to_string(), output_format.to_string()));
    }
    if let Some(background) = profile.resolve_background(transparent_background) {
        fields.push(("background".to_string(), background.to_string()));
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

fn is_image_source_string(source: &str) -> bool {
    let lower = source.to_ascii_lowercase();
    if lower.starts_with("data:") {
        return true;
    }
    if source.starts_with('/') && !source.starts_with("//") {
        return true;
    }
    if source.starts_with("//") {
        return true;
    }
    Url::parse(source)
        .ok()
        .is_some_and(|u| matches!(u.scheme(), "http" | "https"))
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
                    if is_image_source_string(source) {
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
            is_image_source_string(source).then(|| source.to_string())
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
        request.transparent_background,
    ) {
        form = form.text(name, value);
    }

    let total_refs = request.reference_images.len();
    for (index, source) in request.reference_images.iter().enumerate() {
        let image_field = profile.resolve_multipart_image_field_at(index, total_refs);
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
        request.transparent_background,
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
            request.transparent_background,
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
            key_id: Some(1),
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

    async fn capture_transparent_wire(
        server: &mut super::super::wire_test_capture::WireServer,
        adapter: Adapter,
        profile: Value,
        enabled: bool,
        reference_count: usize,
    ) -> super::super::wire_test_capture::Capture {
        let route = make_route(&server.url, adapter, AuthType::Bearer,
            "test-key-SENTINEL-37d29c", "studio-test", vec![], profile);
        let request = ManagedImageRequest {
            job_id: "job-wire".into(),
            prompt: "test".into(),
            aspect_ratio: "16:9".into(),
            resolution: "2K".into(),
            reference_images: (0..reference_count).map(|_| sample_png_data_url()).collect(),
            transparent_background: enabled,
            extra_params: None,
        };
        let client = build_upstream_client(Duration::from_secs(10)).unwrap();
        submit_managed_openai_image(&client, &route, &request).await.unwrap();
        let capture = server.take();
        server.assert_empty();
        capture
    }

    #[tokio::test]
    async fn openai_transparent_generation_and_json_edit_only_add_background() {
        use super::super::wire_test_capture::{Body, WireServer};
        let mut server = WireServer::start().await;
        for adapter in [Adapter::OpenaiImage, Adapter::OpenaiImageAsync] {
            for count in 0..=2 {
                let mut profile = json!({ "edit_format": "json_data_uri", "background": "transparent" });
                let enabled = capture_transparent_wire(&mut server, adapter, profile.clone(), true, count).await;
                let disabled = capture_transparent_wire(&mut server, adapter, profile.clone(), false, count).await;
                profile["background"] = json!("omit");
                let omitted = capture_transparent_wire(&mut server, adapter, profile, false, count).await;
                assert_eq!(enabled.path, if count == 0 { "/v1beta/images/generations" } else { "/v1beta/images/edits" });
                assert_eq!(enabled.path, disabled.path);
                assert_eq!(disabled.path, omitted.path);
                let (Body::Json(enabled), Body::Json(disabled), Body::Json(omitted)) =
                    (enabled.body, disabled.body, omitted.body) else { panic!("expected JSON requests") };
                assert_eq!(disabled, omitted);
                let mut enabled: Value = serde_json::from_str(&enabled).unwrap();
                assert_eq!(enabled.as_object_mut().unwrap().remove("background"), Some(json!("transparent")));
                let disabled: Value = serde_json::from_str(&disabled).unwrap();
                assert_eq!(enabled, disabled);
                assert!(!disabled.as_object().unwrap().contains_key("background"));
            }
        }
    }

    #[tokio::test]
    async fn openai_transparent_multipart_edit_preserves_all_reference_parts() {
        use super::super::wire_test_capture::{Body, WireServer};
        let mut server = WireServer::start().await;
        for adapter in [Adapter::OpenaiImage, Adapter::OpenaiImageAsync] {
            for image_field_mode in ["bracket_when_multiple", "first_single_rest_bracket"] {
                for count in 1..=2 {
                    let profile = json!({ "multipart_image_field": image_field_mode, "background": "transparent" });
                    let enabled = capture_transparent_wire(&mut server, adapter, profile.clone(), true, count).await;
                    let disabled = capture_transparent_wire(&mut server, adapter, profile, false, count).await;
                    assert_eq!(enabled.path, "/v1beta/images/edits");
                    assert_eq!(enabled.path, disabled.path);
                    let (Body::Multipart(mut enabled), Body::Multipart(disabled)) = (enabled.body, disabled.body)
                    else { panic!("expected multipart requests") };
                    let background = STANDARD.encode(b"Content-Disposition: form-data; name=\"background\"\r\n\r\ntransparent");
                    let index = enabled.iter().position(|part| part == &background).unwrap();
                    enabled.remove(index);
                    assert_eq!(enabled, disabled);
                    let images: Vec<_> = disabled.into_iter().filter_map(|part| {
                        let bytes = STANDARD.decode(part).unwrap();
                        let header = bytes.split(|byte| *byte == b'\r').next().unwrap();
                        let header = std::str::from_utf8(header).unwrap();
                        let name = header.strip_prefix("Content-Disposition: form-data; name=\"")?.split('"').next()?;
                        name.starts_with("image").then(|| name.to_owned())
                    }).collect();
                    let expected = match (count, image_field_mode) {
                        (1, _) => vec!["image"],
                        (2, "first_single_rest_bracket") => vec!["image", "image[]"],
                        _ => vec!["image[]", "image[]"],
                    };
                    assert_eq!(images, expected);
                }
            }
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
            false,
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
            false,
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

        // Archetype 3: Async dialect with quality=omit AND references allowed (upstream-model-h)
        let p_async_omit_ref = ImageRequestProfile::from_route_value(
            Adapter::OpenaiImageAsync,
            &json!({
                "quality": "omit",
                "size_mode": "none",
                "send_ratio": true,
                "response_format": "url",
                "async_mode": true,
                "supports_reference_images": true
            }),
        );
        let body = build_profile_generation_body(
            &p_async_omit_ref,
            "upstream-model-h",
            "prompt",
            "4:3",
            "4K",
            false,
        );
        assert_eq!(
            body,
            json!({
                "model": "upstream-model-h",
                "prompt": "prompt",
                "n": 1,
                "ratio": "4:3",
                "response_format": "url",
                "async": true
            })
        );
        assert!(p_async_omit_ref.supports_reference_images);
        assert_eq!(
            build_profile_edit_text_fields(&p_async_omit_ref, "upstream-model-h", "prompt", "4:3", "4K", false),
            vec![
                ("model".to_string(), "upstream-model-h".to_string()),
                ("prompt".to_string(), "prompt".to_string()),
                ("n".to_string(), "1".to_string()),
                ("ratio".to_string(), "4:3".to_string()),
                ("response_format".to_string(), "url".to_string()),
                ("async".to_string(), "true".to_string()),
            ]
        );

        // Archetype 4: Async dialect with tier size (upstream-model-s)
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
            false,
        );
        assert_eq!(
            body,
            json!({
                "model": "upstream-model-s",
                "prompt": "prompt",
                "n": 1,
                "ratio": "3:4",
                "size": "512",
                "quality": "high",
                "response_format": "url",
                "async": true
            })
        );

        // Archetype 5: Pixel-from-ratio JSON edit profile (upstream-model-q)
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
            false,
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

        // Archetype 6: Resolution-table profile with output_format=png and first_single_rest_bracket (upstream-model-t)
        let resolution_table = json!({
            "1K": {
                "1:1": "1024x1024", "3:2": "1536x1024", "2:3": "1024x1536",
                "4:3": "1536x1152", "3:4": "1152x1536", "5:4": "1520x1216",
                "4:5": "1216x1520", "16:9": "1536x864", "9:16": "864x1536",
                "2:1": "1536x768", "1:2": "768x1536", "3:1": "1536x512",
                "1:3": "512x1536", "7:4": "1664x944", "4:7": "944x1664"
            },
            "2K": {
                "1:1": "2048x2048", "3:2": "2048x1360", "2:3": "1360x2048",
                "4:3": "2048x1536", "3:4": "1536x2048", "5:4": "2048x1632",
                "4:5": "1632x2048", "16:9": "2048x1152", "9:16": "1152x2048",
                "2:1": "2048x1024", "1:2": "1024x2048", "3:1": "2048x688",
                "1:3": "688x2048", "7:4": "2208x1264", "4:7": "1264x2208"
            },
            "4K": {
                "1:1": "2880x2880", "3:2": "3520x2352", "2:3": "2352x3520",
                "4:3": "3840x2880", "3:4": "2880x3840", "5:4": "3840x3072",
                "4:5": "3072x3840", "16:9": "3840x2160", "9:16": "2160x3840",
                "2:1": "3840x1920", "1:2": "1920x3840", "3:1": "3840x1280",
                "1:3": "1280x3840", "7:4": "3808x2176", "4:7": "2176x3808"
            }
        });
        let p_table = ImageRequestProfile::from_route_value(
            Adapter::OpenaiImage,
            &json!({
                "quality": "auto",
                "size_mode": "resolution_table",
                "size_table": resolution_table,
                "output_format": "png",
                "response_format": "b64_json",
                "multipart_image_field": "first_single_rest_bracket"
            }),
        );
        for (res, ratio, expected_size) in [
            ("1K", "16:9", "1536x864"),
            ("2K", "3:2", "2048x1360"),
            ("4K", "1:1", "2880x2880"),
            ("4096x1024", "1:2", "4096x1024"),
            ("other", "1:1", "1024x1024"),
        ] {
            let body =
                build_profile_generation_body(&p_table, "upstream-model-t", "audit", ratio, res, false);
            assert_eq!(
                body,
                json!({
                    "model": "upstream-model-t",
                    "prompt": "audit",
                    "n": 1,
                    "size": expected_size,
                    "quality": "auto",
                    "output_format": "png",
                    "response_format": "b64_json"
                }),
                "mismatch for resolution_table {res}/{ratio}"
            );
            let edit_fields =
                build_profile_edit_text_fields(&p_table, "upstream-model-t", "audit", ratio, res, false);
            assert_eq!(
                edit_fields,
                vec![
                    ("model".to_string(), "upstream-model-t".to_string()),
                    ("prompt".to_string(), "audit".to_string()),
                    ("n".to_string(), "1".to_string()),
                    ("output_format".to_string(), "png".to_string()),
                    ("response_format".to_string(), "b64_json".to_string()),
                    ("size".to_string(), expected_size.to_string()),
                    ("quality".to_string(), "auto".to_string()),
                ]
            );
        }
        assert_eq!(p_table.resolve_multipart_image_field_at(0, 1), "image");
        assert_eq!(p_table.resolve_multipart_image_field_at(0, 2), "image");
        assert_eq!(p_table.resolve_multipart_image_field_at(1, 2), "image[]");

        // Archetype 7: Standard OpenAI sync profile (upstream-model-r)
        let p_sync = ImageRequestProfile::from_route_value(Adapter::OpenaiImage, &json!({}));
        let body = build_profile_generation_body(
            &p_sync,
            "upstream-model-r",
            "prompt",
            "16:9",
            "2K",
            false,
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
        assert_eq!(p_sync.resolve_multipart_image_field_at(0, 1), "image");
        assert_eq!(p_sync.resolve_multipart_image_field_at(0, 2), "image[]");
        assert_eq!(p_sync.resolve_multipart_image_field_at(1, 2), "image[]");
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
            transparent_background: false,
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
            transparent_background: false,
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
            transparent_background: false,
            extra_params: None,
        };
        let err = submit_managed_openai_image(&client, &route, &req)
            .await
            .unwrap_err();
        assert_eq!(err, ManagedError::retryable(ManagedErrorCode::UpstreamTimeout));
    }

    #[test]
    fn s1_response_image_source_ignores_status_strings_and_handles_case_insensitive_urls() {
        assert_eq!(
            response_image_source(&json!({"status": "completed", "result": "completed"})),
            None
        );
        assert_eq!(
            response_image_source(&json!({"status": "completed", "output": "ok"})),
            None
        );
        assert_eq!(
            response_image_source(&json!({"data": [{"url": "HTTPS://upstream.invalid/a.png"}]})),
            Some("HTTPS://upstream.invalid/a.png".to_string())
        );
    }

    #[tokio::test]
    async fn s1_and_b1_edit_multipart_json_data_uri_result_path_and_cross_origin_poll_rejection() {
        let mut server = mockito::Server::new_async().await;
        let mut evil = mockito::Server::new_async().await;
        let sentinel_key = "test-key-SENTINEL-s1";

        // 1. Multipart edit with 1 ref uses field `image`, 2 refs uses `image[]`
        let edit_1 = server
            .mock("POST", "/v1/images/edits")
            .match_header("authorization", format!("Bearer {sentinel_key}").as_str())
            .match_body(mockito::Matcher::AllOf(vec![
                mockito::Matcher::Regex(r#"name="image"; filename="reference-1\.(?:png|jpg)""#.to_string()),
                mockito::Matcher::Regex(r#"name="model"\r\n\r\nupstream-model-h"#.to_string()),
            ]))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(r#"{"data":[{"url":"https://upstream.invalid/e1.png"}]}"#)
            .expect(1)
            .create_async()
            .await;

        let route_h = make_route(
            &format!("{}/v1", server.url()),
            Adapter::OpenaiImageAsync,
            AuthType::Bearer,
            sentinel_key,
            "upstream-model-h",
            vec![],
            json!({ "quality": "omit", "supports_reference_images": true }),
        );
        let client = build_upstream_client(Duration::from_secs(10)).unwrap();
        let one_ref = ManagedImageRequest {
            job_id: "job-e1".to_string(),
            prompt: "recolor".to_string(),
            aspect_ratio: "1:1".to_string(),
            resolution: "1K".to_string(),
            reference_images: vec![sample_png_data_url()],
            transparent_background: false,
            extra_params: None,
        };
        let r1 = submit_managed_openai_image(&client, &route_h, &one_ref)
            .await
            .unwrap();
        assert!(matches!(r1, ManagedTaskSubmission::Succeeded(_)));
        edit_1.assert_async().await;
        edit_1.remove_async().await;

        let edit_2 = server
            .mock("POST", "/v1/images/edits")
            .match_body(mockito::Matcher::AllOf(vec![
                mockito::Matcher::Regex(r#"name="image\[\]"; filename="reference-1\.(?:png|jpg)""#.to_string()),
                mockito::Matcher::Regex(r#"name="image\[\]"; filename="reference-2\.(?:png|jpg)""#.to_string()),
            ]))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(r#"{"data":[{"url":"https://upstream.invalid/e2.png"}]}"#)
            .expect(1)
            .create_async()
            .await;
        let two_refs = ManagedImageRequest {
            reference_images: vec![sample_png_data_url(), sample_png_data_url()],
            ..one_ref.clone()
        };
        let r2 = submit_managed_openai_image(&client, &route_h, &two_refs)
            .await
            .unwrap();
        assert!(matches!(r2, ManagedTaskSubmission::Succeeded(_)));
        edit_2.assert_async().await;
        edit_2.remove_async().await;

        // 1b. FirstSingleRestBracket multipart edit sends first as `image`, second as `image[]`, plus output_format=png
        let edit_mixed = server
            .mock("POST", "/v1/images/edits")
            .match_body(mockito::Matcher::AllOf(vec![
                mockito::Matcher::Regex(r#"name="image"; filename="reference-1\.(?:png|jpg)""#.to_string()),
                mockito::Matcher::Regex(r#"name="image\[\]"; filename="reference-2\.(?:png|jpg)""#.to_string()),
                mockito::Matcher::Regex(r#"name="output_format"\r\n\r\npng"#.to_string()),
                mockito::Matcher::Regex(r#"name="size"\r\n\r\n1536x864"#.to_string()),
            ]))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(r#"{"data":[{"b64_json":"AQID"}]}"#)
            .expect(1)
            .create_async()
            .await;
        let route_table = make_route(
            &format!("{}/v1", server.url()),
            Adapter::OpenaiImage,
            AuthType::Bearer,
            sentinel_key,
            "upstream-model-t",
            vec![],
            json!({
                "quality": "auto",
                "size_mode": "resolution_table",
                "size_table": { "1K": { "16:9": "1536x864" } },
                "output_format": "png",
                "response_format": "b64_json",
                "multipart_image_field": "first_single_rest_bracket"
            }),
        );
        let r_mixed = submit_managed_openai_image(
            &client,
            &route_table,
            &ManagedImageRequest {
                aspect_ratio: "16:9".to_string(),
                ..two_refs.clone()
            },
        )
        .await
        .unwrap();
        assert!(matches!(r_mixed, ManagedTaskSubmission::Succeeded(_)));
        edit_mixed.assert_async().await;
        edit_mixed.remove_async().await;

        // 2. JsonDataUri edit sends JSON with images[].image_url data URI
        let edit_json = server
            .mock("POST", "/v1/images/edits")
            .match_header("content-type", "application/json")
            .match_body(mockito::Matcher::AllOf(vec![
                mockito::Matcher::PartialJson(json!({
                    "model": "upstream-model-q",
                    "prompt": "recolor",
                    "n": 1,
                    "size": "1024x1024",
                    "quality": "low",
                    "response_format": "b64_json",
                    "async": true
                })),
                mockito::Matcher::Regex(r#""image_url":"data:image/(?:png|jpeg);base64,"#.to_string()),
            ]))
            .with_status(202)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "task_id": "task-res-1",
                    "status": "running",
                    "status_url": format!("HTTPS://{}/v1/images/tasks/task-res-1?view=summary", server.host_with_port()),
                    "result_url": format!("{}/v1/images/tasks/task-res-1", server.url())
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let route_q = make_route(
            &format!("{}/v1", server.url()),
            Adapter::OpenaiImageAsync,
            AuthType::Bearer,
            sentinel_key,
            "upstream-model-q",
            vec![],
            json!({
                "quality": "from_resolution",
                "size_mode": "pixel_from_ratio",
                "send_ratio": false,
                "response_format": "b64_json",
                "async_mode": true,
                "edit_format": "json_data_uri"
            }),
        );
        let sub_q = submit_managed_openai_image(&client, &route_q, &one_ref)
            .await
            .unwrap();
        let handle_q = match sub_q {
            ManagedTaskSubmission::Queued(h) => h,
            ManagedTaskSubmission::Succeeded(_) => panic!("expected queued"),
        };
        // Note: server is http:// while status_url used HTTPS:// (scheme mismatch) -> stripped/rejected!
        assert_eq!(handle_q.status_path, None);
        assert_eq!(
            handle_q.result_path.as_deref(),
            Some("/v1/images/tasks/task-res-1")
        );
        edit_json.assert_async().await;

        // 3. result_path secondary fetch when summary omits data[]
        let summary_poll = server
            .mock("GET", "/v1/images/task-res-1")
            .with_status(200)
            .with_body(r#"{"id":"task-res-1","status":"completed"}"#)
            .expect(1)
            .create_async()
            .await;
        let result_fetch = server
            .mock("GET", "/v1/images/tasks/task-res-1")
            .match_header("authorization", format!("Bearer {sentinel_key}").as_str())
            .with_status(200)
            .with_body(r#"{"data":[{"url":"https://upstream.invalid/final.png"}]}"#)
            .expect(1)
            .create_async()
            .await;
        let polled = poll_managed_openai_image(&client, &route_q, "job-e1", &handle_q)
            .await
            .unwrap();
        assert!(matches!(
            polled,
            ManagedTaskPollResult::Succeeded(url) if url == "https://upstream.invalid/final.png"
        ));
        summary_poll.assert_async().await;
        result_fetch.assert_async().await;

        // 4. B1: forged protocol-relative cross-origin status_path / result_path must NEVER send auth headers to evil host
        let evil_never_hit = evil
            .mock("GET", "/steal")
            .expect(0)
            .create_async()
            .await;
        let evil_proto_rel = format!("//{}/steal", evil.host_with_port());
        let bad_handle = ManagedTaskHandle {
            task_id: "t-bad".to_string(),
            status_path: Some(evil_proto_rel.clone()),
            result_path: None,
        };
        assert!(poll_managed_openai_image(&client, &route_q, "job-evil", &bad_handle)
            .await
            .is_err());
        assert!(fetch_task_result_image(&client, &route_q, "job-evil", &evil_proto_rel)
            .await
            .is_err());
        evil_never_hit.assert_async().await;
    }

    #[tokio::test]
    async fn v1_differential_all_19_registered_archetypes_full_matrix_exact_equality() {
        use crate::ai::providers::wire_test_capture::{WireGoldens, WireServer};
        let mut server = WireServer::start().await;
        let client = build_upstream_client(Duration::from_secs(10)).unwrap();
        let mut goldens = WireGoldens::default();
        // Complete codename differential matrix covering all 19 currently registered upstream
        // image models across 7 behavioral archetypes (Standard=1, PixelAsync=1, ResolutionTable=1,
        // AsyncFixedWithQuality=12, AsyncFixedOmitQualityNoEdit=3, AsyncFixedOmitQualityWithEdit=1,
        // plus UnifiedTier=1) x 5 resolutions x 5 aspect ratios x (0, 1, 2 reference images).
        let full_resolution_table = json!({
            "1K": {
                "1:1": "1024x1024", "3:2": "1536x1024", "2:3": "1024x1536",
                "4:3": "1536x1152", "3:4": "1152x1536", "5:4": "1520x1216",
                "4:5": "1216x1520", "16:9": "1536x864", "9:16": "864x1536",
                "2:1": "1536x768", "1:2": "768x1536", "3:1": "1536x512",
                "1:3": "512x1536", "7:4": "1664x944", "4:7": "944x1664"
            },
            "2K": {
                "1:1": "2048x2048", "3:2": "2048x1360", "2:3": "1360x2048",
                "4:3": "2048x1536", "3:4": "1536x2048", "5:4": "2048x1632",
                "4:5": "1632x2048", "16:9": "2048x1152", "9:16": "1152x2048",
                "2:1": "2048x1024", "1:2": "1024x2048", "3:1": "2048x688",
                "1:3": "688x2048", "7:4": "2208x1264", "4:7": "1264x2208"
            },
            "4K": {
                "1:1": "2880x2880", "3:2": "3520x2352", "2:3": "2352x3520",
                "4:3": "3840x2880", "3:4": "2880x3840", "5:4": "3840x3072",
                "4:5": "3072x3840", "16:9": "3840x2160", "9:16": "2160x3840",
                "2:1": "3840x1920", "1:2": "1920x3840", "3:1": "3840x1280",
                "1:3": "1280x3840", "7:4": "3808x2176", "4:7": "2176x3808"
            }
        });

        #[derive(Clone, Copy)]
        enum LegacySpec {
            Standard,
            PixelAsync,
            ResolutionTable,
            AsyncFixedWithQuality,
            AsyncFixedOmitQualityNoEdit,
            AsyncFixedOmitQualityWithEdit,
            AsyncUnifiedTier,
        }

        let registered_models: Vec<(&str, Adapter, Value, LegacySpec)> = vec![
            // 1 Standard
            ("upstream-model-r", Adapter::OpenaiImage, json!({}), LegacySpec::Standard),
            // 1 PixelAsync (JsonDataUri)
            (
                "upstream-model-q",
                Adapter::OpenaiImageAsync,
                json!({
                    "quality": "from_resolution",
                    "size_mode": "pixel_from_ratio",
                    "send_ratio": false,
                    "response_format": "b64_json",
                    "async_mode": true,
                    "edit_format": "json_data_uri"
                }),
                LegacySpec::PixelAsync,
            ),
            // 1 ResolutionTable (output_format=png, first_single_rest_bracket)
            (
                "upstream-model-t",
                Adapter::OpenaiImage,
                json!({
                    "quality": "auto",
                    "size_mode": "resolution_table",
                    "size_table": full_resolution_table,
                    "output_format": "png",
                    "response_format": "b64_json",
                    "multipart_image_field": "first_single_rest_bracket"
                }),
                LegacySpec::ResolutionTable,
            ),
            // 12 AsyncFixedWithQuality
            ("upstream-model-a", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
            ("upstream-model-e", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
            ("upstream-model-f", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
            ("upstream-model-g", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
            ("upstream-model-i", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
            ("upstream-model-j", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
            ("upstream-model-k", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
            ("upstream-model-l", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
            ("upstream-model-m", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
            ("upstream-model-n", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
            ("upstream-model-o", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
            ("upstream-model-p", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
            // 3 AsyncFixedOmitQualityNoEdit
            ("upstream-model-b", Adapter::OpenaiImageAsync, json!({"quality":"omit","supports_reference_images":false}), LegacySpec::AsyncFixedOmitQualityNoEdit),
            ("upstream-model-c", Adapter::OpenaiImageAsync, json!({"quality":"omit","supports_reference_images":false}), LegacySpec::AsyncFixedOmitQualityNoEdit),
            ("upstream-model-d", Adapter::OpenaiImageAsync, json!({"quality":"omit","supports_reference_images":false}), LegacySpec::AsyncFixedOmitQualityNoEdit),
            // 1 AsyncFixedOmitQualityWithEdit
            ("upstream-model-h", Adapter::OpenaiImageAsync, json!({"quality":"omit","supports_reference_images":true}), LegacySpec::AsyncFixedOmitQualityWithEdit),
            // +1 UnifiedTier archetype
            ("upstream-model-s", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"tier","allowed_size_tiers":["1K","2K","4K"]}), LegacySpec::AsyncUnifiedTier),
        ];
        assert_eq!(registered_models.len(), 20);

        let resolutions = ["1K", "2K", "4K", "4096x1024", "other"];
        let ratios = ["1:1", "16:9", "3:2", "3:4", "1:2"];

        for (codename, adapter, mut wire, spec) in registered_models {
            wire["background"] = json!("transparent");
            let route = make_route(&server.url, adapter, AuthType::Bearer,
                "test-key-SENTINEL-4c7ab1", codename, vec![], wire);
            let profile = ImageRequestProfile::from_route_value(adapter, &route.request_profile);
            for resolution in resolutions {
                for ratio in ratios {
                    let expected_gen = match spec {
                        LegacySpec::Standard => {
                            let mut obj = json!({
                                "model": codename,
                                "prompt": "audit",
                                "n": 1,
                                "size": resolve_standard_bucket_size(ratio),
                            });
                            if let Some(q) = match resolution {
                                "1K" => Some("low"),
                                "2K" => Some("medium"),
                                "4K" => Some("high"),
                                _ => None,
                            } {
                                obj["quality"] = json!(q);
                            }
                            obj
                        }
                        LegacySpec::PixelAsync => {
                            let mut obj = json!({
                                "model": codename,
                                "prompt": "audit",
                                "n": 1,
                                "size": resolve_pixel_image_size(resolution, ratio),
                                "response_format": "b64_json",
                                "async": true,
                            });
                            if let Some(q) = match resolution {
                                "1K" => Some("low"),
                                "2K" => Some("medium"),
                                "4K" => Some("high"),
                                _ => None,
                            } {
                                obj["quality"] = json!(q);
                            }
                            obj
                        }
                        LegacySpec::ResolutionTable => {
                            let size = match (resolution, ratio) {
                                ("1K", "1:1") => "1024x1024".to_string(),
                                ("1K", "16:9") => "1536x864".to_string(),
                                ("1K", "3:2") => "1536x1024".to_string(),
                                ("1K", "3:4") => "1152x1536".to_string(),
                                ("1K", "1:2") => "768x1536".to_string(),
                                ("2K", "1:1") => "2048x2048".to_string(),
                                ("2K", "16:9") => "2048x1152".to_string(),
                                ("2K", "3:2") => "2048x1360".to_string(),
                                ("2K", "3:4") => "1536x2048".to_string(),
                                ("2K", "1:2") => "1024x2048".to_string(),
                                ("4K", "1:1") => "2880x2880".to_string(),
                                ("4K", "16:9") => "3840x2160".to_string(),
                                ("4K", "3:2") => "3520x2352".to_string(),
                                ("4K", "3:4") => "2880x3840".to_string(),
                                ("4K", "1:2") => "1920x3840".to_string(),
                                _ => resolve_pixel_image_size(resolution, ratio),
                            };
                            json!({
                                "model": codename,
                                "prompt": "audit",
                                "n": 1,
                                "size": size,
                                "quality": "auto",
                                "output_format": "png",
                                "response_format": "b64_json",
                            })
                        }
                        LegacySpec::AsyncFixedWithQuality => json!({
                            "model": codename,
                            "prompt": "audit",
                            "n": 1,
                            "ratio": ratio,
                            "quality": "high",
                            "response_format": "url",
                            "async": true,
                        }),
                        LegacySpec::AsyncFixedOmitQualityNoEdit
                        | LegacySpec::AsyncFixedOmitQualityWithEdit => json!({
                            "model": codename,
                            "prompt": "audit",
                            "n": 1,
                            "ratio": ratio,
                            "response_format": "url",
                            "async": true,
                        }),
                        LegacySpec::AsyncUnifiedTier => {
                            let mut obj = json!({
                                "model": codename,
                                "prompt": "audit",
                                "n": 1,
                                "ratio": ratio,
                                "quality": "high",
                                "response_format": "url",
                                "async": true,
                            });
                            if matches!(resolution, "1K" | "2K" | "4K") {
                                obj["size"] = json!(resolution);
                            }
                            obj
                        }
                    };

                    // 0 reference images: exact full-object JSON equality
                    let actual_gen =
                        build_profile_generation_body(&profile, codename, "audit", ratio, resolution, false);
                    assert_eq!(
                        actual_gen, expected_gen,
                        "generation body mismatch for {codename} {resolution}/{ratio}"
                    );

                    // 1 & 2 reference images: capability + edit fields + multipart field names
                    let expected_supports_refs =
                        !matches!(spec, LegacySpec::AsyncFixedOmitQualityNoEdit);
                    assert_eq!(profile.supports_reference_images, expected_supports_refs);
                    for reference_count in 0..=2 {
                        let result = submit_managed_openai_image(&client, &route, &ManagedImageRequest {
                            job_id: "wire-audit".into(),
                            prompt: "audit".into(),
                            aspect_ratio: ratio.into(),
                            resolution: resolution.into(),
                            reference_images: (0..reference_count).map(|_| sample_png_data_url()).collect(),
                            transparent_background: false,
                            extra_params: None,
                        }).await;
                        let capture = if reference_count == 0 || expected_supports_refs {
                            assert!(matches!(result.unwrap(), ManagedTaskSubmission::Succeeded(_)));
                            Some(server.take())
                        } else {
                            assert_eq!(result.unwrap_err(), ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
                            None
                        };
                        server.assert_empty();
                        goldens.push(format!("{codename}/{resolution}/{ratio}/{reference_count}"), capture);
                    }
                    if expected_supports_refs {
                        let expected_edit_format = if matches!(spec, LegacySpec::PixelAsync) {
                            ImageEditFormat::JsonDataUri
                        } else {
                            ImageEditFormat::Multipart
                        };
                        assert_eq!(profile.edit_format, expected_edit_format);
                        if expected_edit_format == ImageEditFormat::Multipart {
                            let edit_map: BTreeMap<String, String> = build_profile_edit_text_fields(
                                &profile, codename, "audit", ratio, resolution,
                                false,
                            )
                            .into_iter()
                            .collect();
                            let expected_map: BTreeMap<String, String> = expected_gen
                                .as_object()
                                .unwrap()
                                .iter()
                                .map(|(k, v)| {
                                    let s = match v {
                                        Value::String(s) => s.clone(),
                                        Value::Bool(b) => b.to_string(),
                                        Value::Number(n) => n.to_string(),
                                        other => other.to_string(),
                                    };
                                    (k.clone(), s)
                                })
                                .collect();
                            assert_eq!(
                                edit_map, expected_map,
                                "multipart text fields mismatch for {codename} {resolution}/{ratio}"
                            );
                            // 1 ref: always ["image"]
                            assert_eq!(profile.resolve_multipart_image_field_at(0, 1), "image");
                            // 2 refs: ResolutionTable -> ["image", "image[]"], others -> ["image[]", "image[]"]
                            let two_ref_fields = [
                                profile.resolve_multipart_image_field_at(0, 2),
                                profile.resolve_multipart_image_field_at(1, 2),
                            ];
                            let expected_two_ref = if matches!(spec, LegacySpec::ResolutionTable) {
                                ["image", "image[]"]
                            } else {
                                ["image[]", "image[]"]
                            };
                            assert_eq!(
                                two_ref_fields, expected_two_ref,
                                "2-ref attachment fields mismatch for {codename}"
                            );
                        }
                    }
                }
            }
        }
        goldens.assert_matches(include_str!("fixtures/g1-openai-wire.json"));
    }
}
