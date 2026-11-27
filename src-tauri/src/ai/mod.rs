pub mod error;
pub mod generation_recovery;
pub mod providers;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, AUTHORIZATION};
use serde_json::{Map, Value};
use tracing::info;
use url::Url;

use crate::managed::{AuthType, ManagedError, ManagedErrorCode, Route};
use error::AIError;

#[derive(Debug, Clone)]
pub struct ManagedImageRequest {
    pub job_id: String,
    pub prompt: String,
    pub aspect_ratio: String,
    pub resolution: String,
    pub reference_images: Vec<String>,
    pub extra_params: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedTaskHandle {
    pub task_id: String,
    pub status_path: Option<String>,
    pub result_path: Option<String>,
}

#[derive(Debug, Clone)]
pub enum ManagedTaskSubmission {
    Queued(ManagedTaskHandle),
    Succeeded(String),
}

#[derive(Debug, Clone)]
pub enum ManagedTaskPollResult {
    Running,
    Succeeded(String),
    Failed(ManagedError),
}

pub fn build_route_headers(route: &Route) -> Result<HeaderMap, ManagedError> {
    let mut headers = HeaderMap::new();

    match route.auth {
        AuthType::Bearer => {
            let mut val = HeaderValue::from_str(&format!("Bearer {}", route.api_key.expose()))
                .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable))?;
            val.set_sensitive(true);
            headers.insert(AUTHORIZATION, val);
        }
        AuthType::XApiKey => {
            let mut val = HeaderValue::from_str(route.api_key.expose())
                .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable))?;
            val.set_sensitive(true);
            headers.insert(HeaderName::from_static("x-api-key"), val);
        }
        AuthType::XGoogApiKey => {
            let mut val = HeaderValue::from_str(route.api_key.expose())
                .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable))?;
            val.set_sensitive(true);
            headers.insert(HeaderName::from_static("x-goog-api-key"), val);
        }
    }

    for (raw_name, secret_val) in &route.extra_headers {
        let name = HeaderName::from_bytes(raw_name.trim().as_bytes())
            .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable))?;
        let mut val = HeaderValue::from_str(secret_val.expose())
            .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable))?;
        val.set_sensitive(true);
        headers.insert(name, val);
    }

    Ok(headers)
}

/// Strip scheme/host/port from an upstream poll/result URL so only path+query
/// is persisted in SQLite. Rejects cross-origin absolute URLs.
pub fn strip_origin_if_same(base_url: &Url, raw_url: &str) -> Option<String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return None;
    }

    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        let parsed = Url::parse(trimmed).ok()?;
        if parsed.origin() != base_url.origin() {
            return None;
        }
        let mut path_and_query = parsed.path().to_string();
        if let Some(query) = parsed.query() {
            path_and_query.push('?');
            path_and_query.push_str(query);
        }
        return (!path_and_query.is_empty()).then_some(path_and_query);
    }

    let without_fragment = trimmed.split('#').next().unwrap_or(trimmed).trim();
    (!without_fragment.is_empty()).then(|| without_fragment.to_string())
}

/// Resolve an origin-stripped path+query (or relative path) against `route.base_url`.
pub fn resolve_route_path(base_url: &Url, path_or_rel: &str) -> Result<Url, ManagedError> {
    let trimmed = path_or_rel.trim();
    if trimmed.starts_with('/') {
        base_url
            .join(trimmed)
            .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))
    } else {
        let joined = format!(
            "{}/{}",
            base_url.as_str().trim_end_matches('/'),
            trimmed.trim_start_matches('/')
        );
        Url::parse(&joined)
            .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::UpstreamError))
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct VideoContentInput {
    #[serde(rename = "type")]
    pub content_type: String,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
}

#[derive(Debug, Clone)]
pub struct GenerateRequest {
    pub prompt: String,
    pub model: String,
    pub provider_id: Option<String>,
    pub size: String,
    pub aspect_ratio: String,
    pub reference_images: Option<Vec<String>>,
    pub video_content: Option<Vec<VideoContentInput>>,
    pub extra_params: Option<HashMap<String, serde_json::Value>>,
    pub provider_config: Option<HashMap<String, serde_json::Value>>,
    /// Draft task ID - when set, generates final video from this draft
    pub draft_task_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ProviderTaskHandle {
    pub task_id: String,
    pub metadata: Option<serde_json::Value>,
}

#[derive(Debug, Clone)]
pub enum ProviderTaskSubmission {
    Queued(ProviderTaskHandle),
    Succeeded(String),
}

#[derive(Debug, Clone)]
pub struct VideoTaskResult {
    pub url: String,
    pub seed: Option<i64>,
}

#[derive(Debug, Clone)]
pub enum ProviderTaskPollResult {
    Running,
    Succeeded(String),
    SucceededWithMeta { url: String, seed: Option<i64> },
    Failed(String),
}

#[async_trait::async_trait]
pub trait AIProvider: Send + Sync {
    fn name(&self) -> &str;
    fn supports_model(&self, model: &str) -> bool;

    fn list_models(&self) -> Vec<String> {
        Vec::new()
    }

    async fn set_api_key(&self, _api_key: String) -> Result<(), AIError> {
        Err(AIError::Provider(format!(
            "Provider '{}' does not support API key configuration",
            self.name()
        )))
    }

    fn supports_task_resume(&self) -> bool {
        false
    }

    async fn submit_task(&self, _request: GenerateRequest) -> Result<ProviderTaskSubmission, AIError> {
        Err(AIError::Provider(format!(
            "Provider '{}' does not support resumable task submission",
            self.name()
        )))
    }

    async fn poll_task(&self, _handle: ProviderTaskHandle) -> Result<ProviderTaskPollResult, AIError> {
        Err(AIError::Provider(format!(
            "Provider '{}' does not support resumable task polling",
            self.name()
        )))
    }

    async fn poll_task_with_config(
        &self,
        handle: ProviderTaskHandle,
        _provider_config: Option<HashMap<String, serde_json::Value>>,
    ) -> Result<ProviderTaskPollResult, AIError> {
        self.poll_task(handle).await
    }

    async fn generate(&self, request: GenerateRequest) -> Result<String, AIError>;
}

pub struct ProviderRegistry {
    providers: HashMap<String, Arc<dyn AIProvider>>,
    default_provider: Option<String>,
}

impl ProviderRegistry {
    pub fn new() -> Self {
        Self {
            providers: HashMap::new(),
            default_provider: None,
        }
    }

    pub fn register_provider(&mut self, provider: Arc<dyn AIProvider>) {
        let name = provider.name().to_string();
        info!("Registering AI provider: {}", name);
        self.providers.insert(name.clone(), provider);
        if self.default_provider.is_none() {
            self.default_provider = Some(name);
        }
    }

    pub fn get_provider(&self, name: &str) -> Option<&Arc<dyn AIProvider>> {
        self.providers.get(name)
    }

    pub fn get_default_provider(&self) -> Option<&Arc<dyn AIProvider>> {
        self.default_provider
            .as_ref()
            .and_then(|name| self.providers.get(name))
    }

    pub fn list_providers(&self) -> Vec<String> {
        let mut providers = self.providers.keys().cloned().collect::<Vec<String>>();
        providers.sort();
        providers
    }

    pub fn resolve_provider_for_model(&self, model: &str) -> Option<&Arc<dyn AIProvider>> {
        if let Some((provider_id, _)) = model.split_once('/') {
            if let Some(provider) = self.providers.get(provider_id) {
                return Some(provider);
            }
        }

        self.providers
            .values()
            .find(|provider| provider.supports_model(model))
    }

    pub fn supports_model(&self, model: &str) -> bool {
        self.providers
            .values()
            .any(|provider| provider.supports_model(model))
    }

    pub fn list_models(&self) -> Vec<String> {
        let mut seen = HashSet::new();
        let mut models = Vec::new();

        for model in self
            .providers
            .values()
            .flat_map(|provider| provider.list_models())
        {
            if seen.insert(model.clone()) {
                models.push(model);
            }
        }

        models.sort();
        models
    }
}

impl Default for ProviderRegistry {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod managed_helpers_tests {
    use super::*;
    use crate::managed::{Adapter, Secret};

    #[test]
    fn route_headers_mark_all_auth_and_extra_headers_sensitive() {
        let sentinel_key = "test-key-SENTINEL-a1b2c3";
        let sentinel_hdr = "test-hdr-SENTINEL-d4e5f6";
        for (auth, expected_name, expected_val) in [
            (AuthType::Bearer, "authorization", format!("Bearer {sentinel_key}")),
            (AuthType::XApiKey, "x-api-key", sentinel_key.to_string()),
            (AuthType::XGoogApiKey, "x-goog-api-key", sentinel_key.to_string()),
        ] {
            let route = Route {
                revision: "rev-1".to_string(),
                adapter: Adapter::OpenaiImageAsync,
                base_url: Url::parse("https://upstream.invalid/v1").unwrap(),
                auth,
                api_key: Secret::new(sentinel_key),
                upstream_model_id: "upstream-model-a".to_string(),
                extra_headers: vec![("x-tenant-token".to_string(), Secret::new(sentinel_hdr))],
                request_profile: serde_json::json!({}),
            };
            let headers = build_route_headers(&route).unwrap();
            let auth_hdr = headers.get(expected_name).unwrap();
            assert!(auth_hdr.is_sensitive());
            assert_eq!(auth_hdr.to_str().unwrap(), expected_val);

            let extra = headers.get("x-tenant-token").unwrap();
            assert!(extra.is_sensitive());
            assert_eq!(extra.to_str().unwrap(), sentinel_hdr);

            let debug = format!("{:?}", headers);
            assert!(!debug.contains(sentinel_key));
            assert!(!debug.contains(sentinel_hdr));
        }
    }

    #[test]
    fn strips_origin_for_same_origin_urls_and_rejects_foreign_origins() {
        let base = Url::parse("https://upstream.invalid/v1").unwrap();
        assert_eq!(
            strip_origin_if_same(&base, "https://upstream.invalid/v1/images/tasks/t-1?view=summary"),
            Some("/v1/images/tasks/t-1?view=summary".to_string())
        );
        assert_eq!(
            strip_origin_if_same(&base, "/v1/images/t-1"),
            Some("/v1/images/t-1".to_string())
        );
        assert_eq!(
            strip_origin_if_same(&base, "https://evil.invalid/v1/images/t-1"),
            None
        );

        assert_eq!(
            resolve_route_path(&base, "/v1/images/t-1?view=summary")
                .unwrap()
                .as_str(),
            "https://upstream.invalid/v1/images/t-1?view=summary"
        );
        assert_eq!(
            resolve_route_path(&base, "images/t-1").unwrap().as_str(),
            "https://upstream.invalid/v1/images/t-1"
        );
    }
}
