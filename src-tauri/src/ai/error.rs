use reqwest::StatusCode;
use serde_json::Value;
use thiserror::Error;

use crate::managed::{ManagedError, ManagedErrorCode};

#[derive(Error, Debug)]
pub enum AIError {
    #[error("Provider error: {0}")]
    Provider(String),

    #[error("Network error")]
    Network(#[from] reqwest::Error),

    #[error("Transient error: {0}")]
    Transient(String),

    #[error("Image processing error: {0}")]
    Image(#[from] image::ImageError),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),

    #[error("Invalid request: {0}")]
    InvalidRequest(String),

    #[error("Model not supported: {0}")]
    ModelNotSupported(String),

    #[error("Task not found: {0}")]
    TaskNotFound(String),

    #[error("Task failed: {0}")]
    TaskFailed(String),
}

impl AIError {
    pub fn to_managed_error(&self) -> ManagedError {
        match self {
            Self::Network(error) => map_reqwest_error(error),
            Self::Transient(_) => ManagedError::retryable(ManagedErrorCode::UpstreamError),
            Self::InvalidRequest(_) => ManagedError::non_retryable(ManagedErrorCode::InvalidInput),
            Self::ModelNotSupported(_) => {
                ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable)
            }
            Self::TaskFailed(_)
            | Self::TaskNotFound(_)
            | Self::Provider(_)
            | Self::Json(_)
            | Self::Image(_)
            | Self::Io(_) => ManagedError::non_retryable(ManagedErrorCode::UpstreamError),
        }
    }
}

impl serde::Serialize for AIError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::ser::Serializer,
    {
        self.to_managed_error().serialize(serializer)
    }
}

pub fn map_reqwest_error(error: &reqwest::Error) -> ManagedError {
    if error.is_timeout() {
        ManagedError::retryable(ManagedErrorCode::UpstreamTimeout)
    } else {
        ManagedError::retryable(ManagedErrorCode::UpstreamError)
    }
}

fn collect_error_tokens(body: &Value) -> (Vec<String>, Vec<String>) {
    let mut codes = Vec::new();
    let mut messages = Vec::new();

    for pointer in [
        "/error/code",
        "/error/type",
        "/error/status",
        "/code",
        "/type",
        "/status",
        "/error_code",
        "/promptFeedback/blockReason",
        "/candidates/0/finishReason",
    ] {
        if let Some(value) = body.pointer(pointer).and_then(Value::as_str) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                codes.push(trimmed.to_ascii_lowercase());
            }
        }
    }

    for pointer in ["/error/message", "/message", "/error_message", "/error"] {
        if let Some(value) = body.pointer(pointer).and_then(Value::as_str) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                messages.push(trimmed.to_ascii_lowercase());
            }
        }
    }

    (codes, messages)
}

fn is_content_filtered(codes: &[String], messages: &[String]) -> bool {
    const CODE_KEYWORDS: &[&str] = &[
        "content_filter",
        "content_filtered",
        "content_policy",
        "policy_violation",
        "moderation",
        "safety",
        "prohibited_content",
        "image_safety",
        "image_prohibited_content",
        "blocklist",
        "recitation",
        "nsfw",
        "sensitive",
        "spii",
    ];
    if codes
        .iter()
        .any(|token| CODE_KEYWORDS.iter().any(|kw| token.contains(kw)))
    {
        return true;
    }

    const MESSAGE_KEYWORDS: &[&str] = &[
        "content policy",
        "content_policy",
        "content filter",
        "content_filter",
        "safety system",
        "safety filter",
        "safety policy",
        "moderation",
        "prohibited content",
        "nsfw",
    ];
    messages
        .iter()
        .any(|msg| MESSAGE_KEYWORDS.iter().any(|kw| msg.contains(kw)))
}

fn is_quota_error(codes: &[String]) -> bool {
    const QUOTA_KEYWORDS: &[&str] = &[
        "quota",
        "insufficient_quota",
        "billing",
        "insufficient_balance",
        "balance",
        "credit",
        "payment_required",
    ];
    codes
        .iter()
        .any(|token| QUOTA_KEYWORDS.iter().any(|kw| token.contains(kw)))
}

fn is_rate_limit_error(codes: &[String]) -> bool {
    const RATE_KEYWORDS: &[&str] = &["rate_limit", "too_many_requests", "resource_exhausted"];
    codes
        .iter()
        .any(|token| RATE_KEYWORDS.iter().any(|kw| token.contains(kw)))
}

fn is_invalid_param_error(codes: &[String]) -> bool {
    const PARAM_KEYWORDS: &[&str] = &[
        "invalid_argument",
        "invalid_parameter",
        "invalid_request_error",
        "invalid_input",
        "invalid_size",
        "invalid_prompt",
        "bad_request",
    ];
    codes
        .iter()
        .any(|token| PARAM_KEYWORDS.iter().any(|kw| token.contains(kw)))
}

pub fn map_upstream_http_error(
    status: StatusCode,
    body: Option<&Value>,
    is_poll: bool,
) -> ManagedError {
    let (codes, messages) = body.map(collect_error_tokens).unwrap_or_default();

    if is_content_filtered(&codes, &messages) {
        return ManagedError::non_retryable(ManagedErrorCode::ContentFiltered);
    }

    if status == StatusCode::PAYMENT_REQUIRED || is_quota_error(&codes) {
        return ManagedError::non_retryable(ManagedErrorCode::QuotaExceeded);
    }

    if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
        return ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable);
    }

    if status == StatusCode::TOO_MANY_REQUESTS || is_rate_limit_error(&codes) {
        return ManagedError::retryable(ManagedErrorCode::RateLimited);
    }

    if matches!(
        status,
        StatusCode::REQUEST_TIMEOUT | StatusCode::GATEWAY_TIMEOUT
    ) {
        return ManagedError::retryable(ManagedErrorCode::UpstreamTimeout);
    }

    if status == StatusCode::NOT_FOUND {
        if is_poll || codes.iter().any(|c| c.contains("task_not_found")) {
            return ManagedError::non_retryable(ManagedErrorCode::UpstreamError);
        }
        return ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable);
    }

    if matches!(
        status,
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY
    ) || is_invalid_param_error(&codes)
    {
        return ManagedError::non_retryable(ManagedErrorCode::InvalidInput);
    }

    if status.is_server_error() {
        return ManagedError::retryable(ManagedErrorCode::UpstreamError);
    }

    ManagedError::non_retryable(ManagedErrorCode::UpstreamError)
}

pub fn map_upstream_task_failed(body: Option<&Value>) -> ManagedError {
    let (codes, messages) = body.map(collect_error_tokens).unwrap_or_default();

    if is_content_filtered(&codes, &messages) {
        return ManagedError::non_retryable(ManagedErrorCode::ContentFiltered);
    }
    if is_quota_error(&codes) {
        return ManagedError::non_retryable(ManagedErrorCode::QuotaExceeded);
    }
    if is_invalid_param_error(&codes) {
        return ManagedError::non_retryable(ManagedErrorCode::InvalidInput);
    }

    ManagedError::non_retryable(ManagedErrorCode::UpstreamError)
}

pub fn has_gemini_content_block(body: &Value) -> bool {
    let (codes, _) = collect_error_tokens(body);
    is_content_filtered(&codes, &[])
}

pub fn parse_managed_error_code(raw: &str) -> Option<ManagedErrorCode> {
    match raw.trim() {
        "auth_expired" => Some(ManagedErrorCode::AuthExpired),
        "account_disabled" => Some(ManagedErrorCode::AccountDisabled),
        "password_change_required" => Some(ManagedErrorCode::PasswordChangeRequired),
        "control_plane_unavailable" => Some(ManagedErrorCode::ControlPlaneUnavailable),
        "model_unavailable" => Some(ManagedErrorCode::ModelUnavailable),
        "route_changed" => Some(ManagedErrorCode::RouteChanged),
        "rate_limited" => Some(ManagedErrorCode::RateLimited),
        "quota_exceeded" => Some(ManagedErrorCode::QuotaExceeded),
        "content_filtered" => Some(ManagedErrorCode::ContentFiltered),
        "invalid_input" => Some(ManagedErrorCode::InvalidInput),
        "upstream_timeout" => Some(ManagedErrorCode::UpstreamTimeout),
        "upstream_error" => Some(ManagedErrorCode::UpstreamError),
        "download_failed" => Some(ManagedErrorCode::DownloadFailed),
        "cancelled" => Some(ManagedErrorCode::Cancelled),
        "invalid_credentials" => Some(ManagedErrorCode::InvalidCredentials),
        "enterprise_suspended" => Some(ManagedErrorCode::EnterpriseSuspended),
        "enterprise_expired" => Some(ManagedErrorCode::EnterpriseExpired),
        "weak_password" => Some(ManagedErrorCode::WeakPassword),
        "wrong_password" => Some(ManagedErrorCode::WrongPassword),
        _ => None,
    }
}

pub fn default_retryable_for_code(code: ManagedErrorCode) -> bool {
    matches!(
        code,
        ManagedErrorCode::ControlPlaneUnavailable
            | ManagedErrorCode::RateLimited
            | ManagedErrorCode::UpstreamTimeout
            | ManagedErrorCode::DownloadFailed
    )
}

pub fn managed_error_from_stored_code(raw: &str, retryable_override: Option<bool>) -> ManagedError {
    let code = parse_managed_error_code(raw).unwrap_or(ManagedErrorCode::UpstreamError);
    let retryable = retryable_override.unwrap_or_else(|| default_retryable_for_code(code));
    ManagedError::new(code, retryable)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_upstream_http_statuses_and_envelopes_to_closed_managed_error_codes() {
        assert_eq!(
            map_upstream_http_error(
                StatusCode::UNAUTHORIZED,
                Some(&json!({"error": {"code": "invalid_api_key", "message": "bad key on upstream.invalid"}})),
                false
            ),
            ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable)
        );
        assert_eq!(
            map_upstream_http_error(
                StatusCode::FORBIDDEN,
                Some(&json!({"code": "FORBIDDEN", "message": "denied at upstream.invalid"})),
                false
            ),
            ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable)
        );
        assert_eq!(
            map_upstream_http_error(
                StatusCode::PAYMENT_REQUIRED,
                Some(&json!({"error": {"message": "payment required"}})),
                false
            ),
            ManagedError::non_retryable(ManagedErrorCode::QuotaExceeded)
        );
        assert_eq!(
            map_upstream_http_error(
                StatusCode::TOO_MANY_REQUESTS,
                Some(&json!({"error": {"code": "insufficient_quota", "message": "no credits"}})),
                false
            ),
            ManagedError::non_retryable(ManagedErrorCode::QuotaExceeded)
        );
        assert_eq!(
            map_upstream_http_error(
                StatusCode::TOO_MANY_REQUESTS,
                Some(&json!({"error": {"code": "rate_limit_exceeded", "message": "slow down"}})),
                false
            ),
            ManagedError::retryable(ManagedErrorCode::RateLimited)
        );
        assert_eq!(
            map_upstream_http_error(
                StatusCode::BAD_REQUEST,
                Some(&json!({"error": {"type": "invalid_request_error", "message": "invalid ratio"}})),
                false
            ),
            ManagedError::non_retryable(ManagedErrorCode::InvalidInput)
        );
        assert_eq!(
            map_upstream_http_error(
                StatusCode::BAD_REQUEST,
                Some(&json!({"error": {"code": "content_policy_violation", "message": "blocked"}})),
                false
            ),
            ManagedError::non_retryable(ManagedErrorCode::ContentFiltered)
        );
        assert_eq!(
            map_upstream_http_error(
                StatusCode::BAD_GATEWAY,
                Some(&json!({"error": {"type": "image_service_error", "message": "upstream.invalid failed"}})),
                false
            ),
            ManagedError::retryable(ManagedErrorCode::UpstreamError)
        );
        assert_eq!(
            map_upstream_http_error(StatusCode::GATEWAY_TIMEOUT, None, false),
            ManagedError::retryable(ManagedErrorCode::UpstreamTimeout)
        );
        assert_eq!(
            map_upstream_task_failed(Some(&json!({
                "status": "failed",
                "http_status": 502,
                "error": {"type": "image_task_error", "message": "upstream.invalid error"}
            }))),
            ManagedError::non_retryable(ManagedErrorCode::UpstreamError)
        );
    }

    #[test]
    fn ai_error_serializes_as_managed_error_without_exposing_raw_message_or_url() {
        let err = AIError::Provider("secret error at https://upstream.invalid/v1".to_string());
        let serialized = serde_json::to_string(&err).unwrap();
        assert!(!serialized.contains("upstream.invalid"));
        assert!(!serialized.contains("secret error"));
        assert_eq!(
            serde_json::from_str::<ManagedError>(&serialized).unwrap(),
            ManagedError::non_retryable(ManagedErrorCode::UpstreamError)
        );
    }
}
