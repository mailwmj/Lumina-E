use crate::managed::secret::Secret;
use chrono::{DateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt;
use url::Url;

pub const SESSION_CHANGED_EVENT: &str = "managed://session-changed";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ManagedErrorCode {
    AuthExpired,
    AccountDisabled,
    PasswordChangeRequired,
    ControlPlaneUnavailable,
    ModelUnavailable,
    RouteChanged,
    RateLimited,
    QuotaExceeded,
    ContentFiltered,
    InvalidInput,
    UpstreamTimeout,
    UpstreamError,
    DownloadFailed,
    Cancelled,
    InvalidCredentials,
    EnterpriseSuspended,
    EnterpriseExpired,
    WeakPassword,
    WrongPassword,
    InputTooLarge,
    QueueFull,
    SourceExpired,
    SourceNotFound,
    UpstreamRejected,
    UpstreamFailed,
    UpstreamUnavailable,
    JobNotFound,
}

impl ManagedErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AuthExpired => "auth_expired",
            Self::AccountDisabled => "account_disabled",
            Self::PasswordChangeRequired => "password_change_required",
            Self::ControlPlaneUnavailable => "control_plane_unavailable",
            Self::ModelUnavailable => "model_unavailable",
            Self::RouteChanged => "route_changed",
            Self::RateLimited => "rate_limited",
            Self::QuotaExceeded => "quota_exceeded",
            Self::ContentFiltered => "content_filtered",
            Self::InvalidInput => "invalid_input",
            Self::UpstreamTimeout => "upstream_timeout",
            Self::UpstreamError => "upstream_error",
            Self::DownloadFailed => "download_failed",
            Self::Cancelled => "cancelled",
            Self::InvalidCredentials => "invalid_credentials",
            Self::EnterpriseSuspended => "enterprise_suspended",
            Self::EnterpriseExpired => "enterprise_expired",
            Self::WeakPassword => "weak_password",
            Self::WrongPassword => "wrong_password",
            Self::InputTooLarge => "input_too_large",
            Self::QueueFull => "queue_full",
            Self::SourceExpired => "source_expired",
            Self::SourceNotFound => "source_not_found",
            Self::UpstreamRejected => "upstream_rejected",
            Self::UpstreamFailed => "upstream_failed",
            Self::UpstreamUnavailable => "upstream_unavailable",
            Self::JobNotFound => "job_not_found",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManagedError {
    pub code: ManagedErrorCode,
    pub retryable: bool,
}

impl ManagedError {
    pub const fn new(code: ManagedErrorCode, retryable: bool) -> Self {
        Self { code, retryable }
    }

    pub const fn retryable(code: ManagedErrorCode) -> Self {
        Self {
            code,
            retryable: true,
        }
    }

    pub const fn non_retryable(code: ManagedErrorCode) -> Self {
        Self {
            code,
            retryable: false,
        }
    }
}

impl fmt::Display for ManagedError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code.as_str())
    }
}

impl std::error::Error for ManagedError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Adapter {
    OpenaiImage,
    OpenaiImageAsync,
    GeminiImage,
    OpenaiChat,
}

impl Adapter {
    pub const ALL: [Self; 4] = [
        Self::OpenaiImage,
        Self::OpenaiImageAsync,
        Self::GeminiImage,
        Self::OpenaiChat,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OpenaiImage => "openai_image",
            Self::OpenaiImageAsync => "openai_image_async",
            Self::GeminiImage => "gemini_image",
            Self::OpenaiChat => "openai_chat",
        }
    }

    pub const fn query_value() -> &'static str {
        "openai_image,openai_image_async,gemini_image,openai_chat,relay,relay_video"
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum AuthType {
    #[serde(rename = "bearer")]
    Bearer,
    #[serde(rename = "x-api-key")]
    XApiKey,
    #[serde(rename = "x-goog-api-key")]
    XGoogApiKey,
}

#[derive(Clone)]
pub struct Route {
    pub revision: String,
    pub key_id: Option<i64>,
    pub adapter: Adapter,
    pub base_url: Url,
    pub auth: AuthType,
    pub api_key: Secret,
    pub upstream_model_id: String,
    pub extra_headers: Vec<(String, Secret)>,
    pub request_profile: serde_json::Value,
}

impl fmt::Debug for Route {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Route")
            .field("revision", &self.revision)
            .field("adapter", &self.adapter)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone)]
pub struct RouteSnapshot {
    pub route: Route,
    pub public_model_id: String,
    pub epoch: u64,
}

fn deserialize_id_as_string<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct IdVisitor;
    impl<'de> serde::de::Visitor<'de> for IdVisitor {
        type Value = String;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a string or integer id")
        }

        fn visit_str<E: serde::de::Error>(self, value: &str) -> Result<Self::Value, E> {
            Ok(value.to_string())
        }

        fn visit_string<E: serde::de::Error>(self, value: String) -> Result<Self::Value, E> {
            Ok(value)
        }

        fn visit_i64<E: serde::de::Error>(self, value: i64) -> Result<Self::Value, E> {
            Ok(value.to_string())
        }

        fn visit_u64<E: serde::de::Error>(self, value: u64) -> Result<Self::Value, E> {
            Ok(value.to_string())
        }
    }
    deserializer.deserialize_any(IdVisitor)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicAccount {
    #[serde(deserialize_with = "deserialize_id_as_string")]
    pub user_id: String,
    pub username: String,
    pub display_name: String,
    pub enterprise_name: String,
    pub must_change_password: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicSession {
    pub account: PublicAccount,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelCapability {
    Image,
    Text,
    Model3d,
    Model3dSplit,
    ImageMatting,
    Video,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ImagePrices {
    pub generate: BTreeMap<String, u64>,
    pub edit: BTreeMap<String, u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct PublicImageModelOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_prices: Option<ImagePrices>,
    #[serde(default)]
    pub aspect_ratios: Vec<String>,
    #[serde(default)]
    pub resolutions: Vec<String>,
    #[serde(default)]
    pub default_aspect_ratio: Option<String>,
    #[serde(default)]
    pub default_resolution: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub supports_transparent_background: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicModel3dOptions {
    pub inputs: Vec<String>,
    pub generate_types: Vec<String>,
    pub face_count: FaceCountOptions,
    pub styles: Vec<String>,
    pub tex_resolutions: Vec<String>,
    pub tex_formats: Vec<String>,
    pub model_formats: Vec<String>,
    pub max_outputs: u32,
    /// Parameters the upstream supports; absent means every parameter is supported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_params: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FaceCountOptions {
    pub min: u32,
    pub max: u32,
    pub default: u32,
    /// Explicit face count tiers; absent means the client shows a free-range slider.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<u32>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VideoMode {
    Text,
    Reference,
    Frames,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VideoBillingUnit {
    Second,
    Video,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicVideoRules {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_max: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub short_seconds_max_images: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_min_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_max_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_min_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_max_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_total_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_total_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_total_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_total_lte_output: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_max_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reference_cost_warning: Option<bool>,
}

impl PublicVideoRules {
    fn is_valid(&self, durations: &[u32]) -> bool {
        // TranAPI's integer limits also need to round-trip through JavaScript.
        let valid_limit = |n: u64| (1..=9_007_199_254_740_991).contains(&n);
        let valid_duration = |min: Option<u64>, max: Option<u64>, total: Option<u64>| {
            min.is_none_or(valid_limit)
                && [max, total, self.media_total_ms]
                    .into_iter()
                    .flatten()
                    .all(|n| valid_limit(n) && min.is_none_or(|m| m <= n))
        };
        self.prompt_max.is_none_or(|n| (1..=16_000).contains(&n))
            && self.short_seconds_max_images.is_none_or(|n| {
                n <= 50
                    && !durations.contains(&0)
                    && durations.windows(2).any(|pair| pair[0] != pair[1])
            })
            && self.audio_max_bytes.is_none_or(valid_limit)
            && valid_duration(self.video_min_ms, self.video_max_ms, self.video_total_ms)
            && valid_duration(self.audio_min_ms, self.audio_max_ms, self.audio_total_ms)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicVideoOptions {
    pub modes: Vec<VideoMode>,
    pub aspect_ratios: Vec<String>,
    pub resolutions: Vec<String>,
    pub durations: Vec<u32>,
    pub default_aspect_ratio: String,
    pub default_resolution: String,
    pub default_duration: u32,
    pub max_images: u32,
    pub max_videos: u32,
    pub max_audios: u32,
    pub max_total: u32,
    pub min_images: u32,
    pub reference_landscape_only: bool,
    pub billing_unit: VideoBillingUnit,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules: Option<Box<PublicVideoRules>>,
    pub sale_prices: BTreeMap<String, u64>,
}

impl PublicVideoOptions {
    fn is_valid(&self) -> bool {
        !self.modes.is_empty()
            && self.aspect_ratios.contains(&self.default_aspect_ratio)
            && self.resolutions.contains(&self.default_resolution)
            && self.durations.contains(&self.default_duration)
            && self.min_images <= self.max_images.min(self.max_total)
            && self
                .rules
                .as_deref()
                .is_none_or(|rules| rules.is_valid(&self.durations))
            && self
                .sale_prices
                .keys()
                .all(|key| self.resolutions.contains(key))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmptyModelOptions {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PublicModelOptions {
    Model3d(PublicModel3dOptions),
    Video(PublicVideoOptions),
    #[serde(deserialize_with = "deserialize_empty_model_options")]
    Empty(EmptyModelOptions),
    Image(PublicImageModelOptions),
}

fn deserialize_empty_model_options<'de, D>(deserializer: D) -> Result<EmptyModelOptions, D::Error>
where
    D: serde::Deserializer<'de>,
{
    // Without a capability, a nonempty object must still be tried as image options.
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Empty {}

    Empty::deserialize(deserializer).map(|_| EmptyModelOptions {})
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PublicModel {
    pub public_model_id: String,
    pub display_name: String,
    pub capability: ModelCapability,
    #[serde(default)]
    pub sort_order: i32,
    #[serde(default)]
    pub supports_edit: Option<bool>,
    #[serde(default)]
    pub max_reference_images: Option<u32>,
    #[serde(default)]
    pub supports_vision: Option<bool>,
    #[serde(default)]
    pub supports_tools: Option<bool>,
    #[serde(default)]
    pub reasoning_efforts: Option<Vec<String>>,
    #[serde(default)]
    pub options: Option<PublicModelOptions>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionChangedReason {
    Logout,
    Expired,
    Disabled,
    PasswordChanged,
    PasswordChangeRequired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionChangedEvent {
    pub reason: SessionChangedReason,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentStreamEvent {
    Head { status: u16, content_type: String },
    Chunk { text: String },
    End,
    Failed { error: ManagedError },
}

#[derive(Deserialize)]
pub(crate) struct TokensResponse {
    pub access_token: Secret,
    #[serde(default)]
    pub access_expires_at: Option<serde_json::Value>,
    pub refresh_token: Secret,
    #[serde(default)]
    pub refresh_expires_at: Option<serde_json::Value>,
    pub account: PublicAccount,
}

#[derive(Deserialize)]
pub(crate) struct RuntimeConfigResponse {
    #[serde(default)]
    pub ttl_seconds: Option<u64>,
    #[serde(default)]
    pub models: Vec<RuntimeConfigModelWire>,
}

#[derive(Deserialize)]
pub(crate) struct RuntimeConfigModelWire {
    pub public_model_id: String,
    pub display_name: String,
    pub capability: ModelCapability,
    #[serde(default)]
    pub sort_order: i32,
    #[serde(default)]
    pub supports_edit: Option<bool>,
    #[serde(default)]
    pub max_reference_images: Option<u32>,
    #[serde(default)]
    pub supports_vision: Option<bool>,
    #[serde(default)]
    pub supports_tools: Option<bool>,
    #[serde(default)]
    pub reasoning_efforts: Option<Vec<String>>,
    #[serde(default)]
    pub options: Option<serde_json::Value>,
    pub delivery: Option<String>,
    pub route: Option<RouteWire>,
}

fn default_request_profile() -> serde_json::Value {
    serde_json::Value::Object(Default::default())
}

#[derive(Deserialize)]
pub(crate) struct RouteWire {
    pub revision: String,
    #[serde(default)]
    pub key_id: Option<i64>,
    pub adapter_type: Adapter,
    pub base_url: String,
    pub auth_type: AuthType,
    pub api_key: Secret,
    pub upstream_model_id: String,
    #[serde(default)]
    pub extra_headers: BTreeMap<String, Secret>,
    #[serde(default = "default_request_profile")]
    pub request_profile: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageReportItem {
    pub event_id: String,
    pub key_id: i64,
    pub public_model_id: String,
    pub route_revision: String,
    pub action: String,
    pub resolution: String,
    pub status: String,
    pub billable_units: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    pub occurred_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct UsageReportRejectedItem {
    pub event_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct UsageReportResponse {
    pub accepted: u32,
    pub duplicates: u32,
    #[serde(default)]
    pub rejected: Vec<UsageReportRejectedItem>,
}

#[derive(Debug)]
pub(crate) enum RuntimeConfigModelError {
    InvalidOptions(ModelCapability),
    InvalidRoute,
}

impl RuntimeConfigModelError {
    pub(crate) fn skip_model(&self) -> bool {
        matches!(
            self,
            Self::InvalidOptions(
                ModelCapability::Model3d
                    | ModelCapability::Model3dSplit
                    | ModelCapability::ImageMatting
                    | ModelCapability::Video
            )
        )
    }
}

impl RuntimeConfigModelWire {
    pub(crate) fn into_public_and_route(
        self,
    ) -> Result<(PublicModel, Option<Route>), RuntimeConfigModelError> {
        let options = self
            .options
            .map(|value| match self.capability {
                ModelCapability::Video => {
                    serde_json::from_value(value).map(PublicModelOptions::Video)
                }
                ModelCapability::Model3d => {
                    serde_json::from_value(value).map(PublicModelOptions::Model3d)
                }
                ModelCapability::Model3dSplit | ModelCapability::ImageMatting => {
                    serde_json::from_value(value).map(PublicModelOptions::Empty)
                }
                ModelCapability::Image | ModelCapability::Text => {
                    serde_json::from_value(value).map(PublicModelOptions::Image)
                }
            })
            .transpose()
            .map_err(|_| RuntimeConfigModelError::InvalidOptions(self.capability))?;

        if self.capability == ModelCapability::Video
            && (self.delivery.as_deref() != Some("relay")
                || self.route.is_some()
                || !matches!(&options, Some(PublicModelOptions::Video(video)) if video.is_valid()))
        {
            return Err(RuntimeConfigModelError::InvalidOptions(
                ModelCapability::Video,
            ));
        }

        let public_model = PublicModel {
            public_model_id: self.public_model_id,
            display_name: self.display_name,
            capability: self.capability,
            sort_order: self.sort_order,
            supports_edit: self.supports_edit,
            max_reference_images: self.max_reference_images,
            supports_vision: self.supports_vision,
            supports_tools: self.supports_tools,
            reasoning_efforts: self.reasoning_efforts,
            options,
        };

        if self.delivery.as_deref() == Some("relay") {
            return Ok((public_model, None));
        }

        let route = self.route.ok_or(RuntimeConfigModelError::InvalidRoute)?;
        let base_url =
            Url::parse(&route.base_url).map_err(|_| RuntimeConfigModelError::InvalidRoute)?;
        if !matches!(base_url.scheme(), "http" | "https") {
            return Err(RuntimeConfigModelError::InvalidRoute);
        }
        let route = Route {
            revision: route.revision,
            key_id: route.key_id,
            adapter: route.adapter_type,
            base_url,
            auth: route.auth_type,
            api_key: route.api_key,
            upstream_model_id: route.upstream_model_id,
            extra_headers: route.extra_headers.into_iter().collect(),
            request_profile: route.request_profile,
        };

        Ok((public_model, Some(route)))
    }
}

#[derive(Deserialize)]
pub(crate) struct ControlPlaneErrorEnvelope {
    pub error: ControlPlaneErrorDetail,
}

#[derive(Deserialize)]
pub(crate) struct ControlPlaneErrorDetail {
    pub code: String,
}

pub(crate) fn parse_expires_at(value: Option<&serde_json::Value>) -> Option<DateTime<Utc>> {
    match value? {
        serde_json::Value::String(raw) => DateTime::parse_from_rfc3339(raw)
            .ok()
            .map(|dt| dt.with_timezone(&Utc)),
        serde_json::Value::Number(num) => {
            let raw = num.as_i64()?;
            if raw >= 10_000_000_000 {
                Utc.timestamp_millis_opt(raw).single()
            } else {
                Utc.timestamp_opt(raw, 0).single()
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_is_opt_in_and_only_publishes_valid_relay_options() {
        assert!(Adapter::query_value()
            .split(',')
            .any(|name| name == "relay_video"));
        let options = serde_json::json!({
            "modes": ["text", "frames", "reference"],
            "aspect_ratios": ["16:9", "9:16"], "default_aspect_ratio": "16:9",
            "resolutions": ["720p", "1080p"], "default_resolution": "720p",
            "durations": [5,10,15], "default_duration": 10, "reference_landscape_only": false,
            "min_images": 0, "max_images": 9, "max_videos": 3, "max_audios": 3, "max_total": 12,
            "billing_unit": "second", "sale_prices": {"720p": 2500}
        });
        let mut video = serde_json::json!({
            "public_model_id": "movie", "display_name": "Movie", "capability": "video",
            "delivery": "relay", "options": options
        });
        video["options"]["private"] = serde_json::json!("test-key-SENTINEL-redacted");
        let parse = |data: serde_json::Value| {
            serde_json::from_value::<RuntimeConfigModelWire>(data)
                .unwrap()
                .into_public_and_route()
        };
        let (model, route) = parse(video.clone()).unwrap();
        assert_eq!(model.capability, ModelCapability::Video);
        assert_eq!(serde_json::to_value(model.options).unwrap(), options);
        assert!(route.is_none());

        let mut direct = video.clone();
        direct["delivery"] = serde_json::json!("direct");
        video["options"]["default_duration"] = serde_json::json!(30);
        for invalid in [video, direct] {
            assert!(matches!(
                parse(invalid),
                Err(RuntimeConfigModelError::InvalidOptions(
                    ModelCapability::Video
                ))
            ));
        }
    }

    #[test]
    fn video_rules_round_trip_from_runtime_config_to_the_public_catalog() {
        use serde_json::json;

        let rules = json!({
            "prompt_max": 15000, "short_seconds_max_images": 0,
            "video_min_ms": 1000, "video_max_ms": 15000, "video_total_ms": 20000,
            "audio_min_ms": 500, "audio_max_ms": 30000, "audio_total_ms": 30000,
            "media_total_ms": 45000, "video_total_lte_output": false,
            "audio_max_bytes": 10485760, "reference_cost_warning": true
        });
        let model = json!({
            "public_model_id": "movie", "display_name": "Movie",
            "capability": "video", "delivery": "relay",
            "options": {
                "modes": ["text", "reference"], "resolutions": ["720p"],
                "default_resolution": "720p", "aspect_ratios": ["adaptive", "16:9"],
                "default_aspect_ratio": "adaptive", "durations": [4,5], "default_duration": 5,
                "reference_landscape_only": false, "min_images": 0, "max_images": 9,
                "max_videos": 3, "max_audios": 3, "max_total": 12,
                "billing_unit": "second", "sale_prices": {"720p": 2500}, "rules": rules
            }
        });
        let mut catalog = vec![model.clone()];
        catalog[0]["options"]["rules"]["private"] = json!("test-key-SENTINEL-redacted");
        for invalid in [
            json!({"prompt_max": 16001}),
            json!({"short_seconds_max_images": 51}),
            json!({"audio_max_bytes": 0}),
            json!({"video_min_ms": 2000, "media_total_ms": 1000}),
            json!({"audio_min_ms": 10, "audio_max_ms": 9}),
            json!({"video_total_lte_output": "true"}),
        ] {
            let mut bad = model.clone();
            bad["options"]["rules"] = invalid;
            catalog.push(bad);
        }
        for durations in [json!([5]), json!([0, 5]), json!([5, 5])] {
            let mut bad = model.clone();
            bad["options"]["durations"] = durations;
            catalog.push(bad);
        }
        let mut partial = model.clone();
        partial["options"]["rules"] = json!({"prompt_max": 16000});
        catalog.push(partial.clone());
        let wire = json!({"models": catalog}).to_string();
        let config: RuntimeConfigResponse = serde_json::from_str(&wire).unwrap();
        let mut published = Vec::new();
        for entry in config.models {
            match entry.into_public_and_route() {
                Ok((public, route)) => {
                    assert!(route.is_none());
                    published.push(serde_json::to_value(public.options).unwrap());
                }
                Err(err) => assert!(err.skip_model()),
            }
        }
        assert_eq!(
            published,
            vec![model["options"].clone(), partial["options"].clone()]
        );
    }

    #[test]
    fn public_image_options_transparency_defaults_false() {
        for (input, expected) in [
            (serde_json::json!({}), false),
            (serde_json::json!({"supports_transparent_background": false}), false),
            (serde_json::json!({"supports_transparent_background": true}), true),
        ] {
            let options: PublicImageModelOptions = serde_json::from_value(input).unwrap();
            assert_eq!(options.supports_transparent_background, expected);
            let output = serde_json::to_value(options).unwrap();
            assert_eq!(
                output.get("supports_transparent_background").and_then(serde_json::Value::as_bool),
                expected.then_some(true),
            );
        }
    }

    #[test]
    fn untagged_public_image_options_preserve_aspect_ratios() {
        let options: PublicModelOptions =
            serde_json::from_value(serde_json::json!({ "aspect_ratios": ["1:1"] })).unwrap();

        assert_eq!(
            options,
            PublicModelOptions::Image(PublicImageModelOptions {
                aspect_ratios: vec!["1:1".to_string()],
                ..Default::default()
            })
        );
    }

    #[test]
    fn public_dtos_and_route_debug_never_expose_secrets_or_upstream_fields() {
        let sentinel_key = "test-key-SENTINEL-8f3a9c21";
        let sentinel_header = "test-hdr-SENTINEL-4b7d1e02";
        let sentinel_upstream_model = "upstream-model-SENTINEL-9a2c";

        let raw_runtime_model = serde_json::json!({
            "public_model_id": "studio-image-pro",
            "display_name": "Studio Image Pro",
            "capability": "image",
            "sort_order": 1,
            "supports_edit": true,
            "max_reference_images": 4,
            "options": {
                "aspect_ratios": ["1:1", "16:9"],
                "resolutions": ["2K"],
                "default_aspect_ratio": "1:1",
                "default_resolution": "2K",
                "image_prices": {"generate": {"*": 1500}, "edit": {"2K": 2400}}
            },
            "route": {
                "revision": "rev-1",
                "adapter_type": "openai_image",
                "base_url": "https://upstream.invalid/v1",
                "auth_type": "bearer",
                "api_key": sentinel_key,
                "upstream_model_id": sentinel_upstream_model,
                "extra_headers": { "x-custom-secret": sentinel_header },
                "request_profile": { "quality": "high" }
            }
        });

        let wire: RuntimeConfigModelWire =
            serde_json::from_value(raw_runtime_model).expect("valid runtime model wire");
        let (public_model, route) = wire
            .into_public_and_route()
            .expect("split into public model and route");

        assert_eq!(
            serde_json::to_value(&public_model).unwrap()["options"]["image_prices"]["edit"]["2K"],
            2400
        );
        let public_session = PublicSession {
            account: PublicAccount {
                user_id: "42".to_string(),
                username: "alice".to_string(),
                display_name: "Alice".to_string(),
                enterprise_name: "Acme".to_string(),
                must_change_password: false,
            },
        };
        let managed_error = ManagedError::non_retryable(ManagedErrorCode::UpstreamError);

        for serialized in [
            serde_json::to_string(&public_session).expect("serialize PublicSession"),
            serde_json::to_string(&public_model).expect("serialize PublicModel"),
            serde_json::to_string(&managed_error).expect("serialize ManagedError"),
        ] {
            for forbidden in [
                "api_key",
                "base_url",
                "upstream_model_id",
                "request_profile",
                sentinel_key,
                sentinel_header,
                sentinel_upstream_model,
                "upstream.invalid",
            ] {
                assert!(
                    !serialized.contains(forbidden),
                    "serialized DTO unexpectedly contained {forbidden}: {serialized}"
                );
            }
        }

        let route_debug = format!("{:?}", route.unwrap());
        assert!(!route_debug.contains(sentinel_key));
        assert!(!route_debug.contains(sentinel_header));
        assert!(route_debug.contains("rev-1"));
    }

    #[test]
    fn route_and_snapshot_debug_omit_all_upstream_secrets_and_field_names() {
        let sentinel_key = "test-key-SENTINEL-a6debug";
        let sentinel_header = "test-hdr-SENTINEL-a6debug";
        let sentinel_upstream_model = "upstream-model-SENTINEL-a6debug";

        let raw_runtime_model = serde_json::json!({
            "public_model_id": "studio-image-pro",
            "display_name": "Studio Image Pro",
            "capability": "image",
            "sort_order": 1,
            "route": {
                "revision": "rev-a6",
                "adapter_type": "openai_image",
                "base_url": "https://upstream.invalid/v1",
                "auth_type": "bearer",
                "api_key": sentinel_key,
                "upstream_model_id": sentinel_upstream_model,
                "extra_headers": { "x-private": sentinel_header },
                "request_profile": { "nested_key": sentinel_key }
            }
        });
        let wire: RuntimeConfigModelWire = serde_json::from_value(raw_runtime_model).unwrap();
        let (_, route) = wire.into_public_and_route().unwrap();
        let route = route.unwrap();
        let snapshot = RouteSnapshot {
            route: route.clone(),
            public_model_id: "studio-image-pro".to_string(),
            epoch: 7,
        };

        for debug_output in [format!("{:?}", route), format!("{:?}", snapshot)] {
            for forbidden in [
                sentinel_key,
                sentinel_header,
                sentinel_upstream_model,
                "upstream.invalid",
                "api_key",
                "base_url",
                "upstream_model_id",
                "request_profile",
            ] {
                assert!(
                    !debug_output.contains(forbidden),
                    "debug output leaked {forbidden}: {debug_output}"
                );
            }
            assert!(debug_output.contains("rev-a6"));
            assert!(debug_output.contains("OpenaiImage"));
        }
    }

    #[test]
    fn managed_error_code_and_agent_stream_event_serialize_as_snake_case() {
        let err = ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable);
        let err_json = serde_json::to_value(&err).unwrap();
        assert_eq!(
            err_json,
            serde_json::json!({ "code": "control_plane_unavailable", "retryable": true })
        );

        let failed = AgentStreamEvent::Failed {
            error: ManagedError::non_retryable(ManagedErrorCode::UpstreamError),
        };
        assert_eq!(
            serde_json::to_value(&failed).unwrap(),
            serde_json::json!({
                "type": "failed",
                "error": { "code": "upstream_error", "retryable": false }
            })
        );

        let account_from_int_id: PublicAccount = serde_json::from_value(serde_json::json!({
            "user_id": 1001,
            "username": "bob",
            "display_name": "Bob",
            "enterprise_name": "Acme",
            "must_change_password": true
        }))
        .expect("accept numeric user_id");
        assert_eq!(account_from_int_id.user_id, "1001");
    }
}
