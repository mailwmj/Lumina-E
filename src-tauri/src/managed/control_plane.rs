use crate::managed::secret::Secret;
use crate::managed::types::{
    Adapter, ControlPlaneErrorEnvelope, ManagedError, ManagedErrorCode, RuntimeConfigResponse,
    TokensResponse, UsageReportItem, UsageReportResponse,
};
use reqwest::header::{HeaderValue, AUTHORIZATION, CACHE_CONTROL};
use reqwest::{Method, RequestBuilder, Response, StatusCode};
use serde::Serialize;
use std::time::Duration;
use tracing::{info, warn};

pub const DEFAULT_CONTROL_PLANE_URL: &str = "https://luminae.wmj.lol";
const CLIENT_API_PREFIX: &str = "/api/v1/client";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const RELAY_SUBMIT_TIMEOUT: Duration = Duration::from_secs(120);

/// Pure resolver for the control plane base URL.
/// When `is_release` is `true` (corresponding to `cfg!(not(debug_assertions))`),
/// `runtime_override` is strictly ignored so release builds cannot be redirected at runtime.
pub fn resolve_control_plane_base_url_with(
    compile_time_url: Option<&str>,
    runtime_override: Option<&str>,
    is_release: bool,
) -> String {
    let selected = if !is_release {
        runtime_override
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .or_else(|| {
                compile_time_url
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
            })
    } else {
        compile_time_url
            .map(str::trim)
            .filter(|value| !value.is_empty())
    }
    .unwrap_or(DEFAULT_CONTROL_PLANE_URL);

    selected.trim_end_matches('/').to_string()
}

pub fn resolve_control_plane_base_url() -> String {
    let compile_time = option_env!("LUMINA_CONTROL_PLANE_URL");
    #[cfg(debug_assertions)]
    let runtime_override = std::env::var("LUMINA_CONTROL_PLANE_URL").ok();
    #[cfg(not(debug_assertions))]
    let runtime_override: Option<String> = None;

    resolve_control_plane_base_url_with(
        compile_time,
        runtime_override.as_deref(),
        cfg!(not(debug_assertions)),
    )
}

#[derive(Debug)]
pub(crate) enum AuthedCallError {
    AccessUnauthorized,
    Managed(ManagedError),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LogoutOutcome {
    Completed,
    AccessUnauthorized,
}

#[derive(Clone)]
pub(crate) struct ControlPlaneClient {
    http: reqwest::Client,
    base_url: String,
}

#[derive(Serialize)]
struct LoginBody<'a> {
    username: &'a str,
    password: &'a str,
}

#[derive(Serialize)]
struct RefreshBody<'a> {
    refresh_token: &'a str,
}

#[derive(Serialize)]
struct ChangePasswordBody<'a> {
    current_password: &'a str,
    new_password: &'a str,
}

fn bearer_header(token: &Secret) -> Result<HeaderValue, ManagedError> {
    let mut value = HeaderValue::from_str(&format!("Bearer {}", token.expose()))
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::AuthExpired))?;
    value.set_sensitive(true);
    Ok(value)
}

async fn read_error_code(response: reqwest::Response) -> Option<String> {
    response
        .json::<ControlPlaneErrorEnvelope>()
        .await
        .ok()
        .map(|envelope| envelope.error.code)
}

fn map_forbidden_code(wire_code: Option<&str>, allow_password_change_required: bool) -> ManagedError {
    let code = match wire_code {
        Some("password_change_required") if allow_password_change_required => {
            ManagedErrorCode::PasswordChangeRequired
        }
        Some("enterprise_suspended") => ManagedErrorCode::EnterpriseSuspended,
        Some("enterprise_expired") => ManagedErrorCode::EnterpriseExpired,
        Some("account_disabled") | _ => ManagedErrorCode::AccountDisabled,
    };
    ManagedError::non_retryable(code)
}

fn map_transport_error(event: &'static str, error: &reqwest::Error) -> ManagedError {
    let kind = if error.is_timeout() {
        "timeout"
    } else if error.is_connect() {
        "connect"
    } else {
        "request"
    };
    let err = ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable);
    warn!(
        event = event,
        kind = kind,
        code = err.code.as_str(),
        "managed control plane transport error"
    );
    err
}

pub(crate) fn relay_error(code: Option<&str>) -> ManagedError {
    use ManagedErrorCode::*;
    match code {
        Some("invalid_input") => ManagedError::non_retryable(InvalidInput),
        Some("input_too_large") => ManagedError::non_retryable(InputTooLarge),
        Some("queue_full") => ManagedError::retryable(QueueFull),
        Some("source_expired") => ManagedError::non_retryable(SourceExpired),
        Some("source_not_found") => ManagedError::non_retryable(SourceNotFound),
        Some("quota_exceeded") => ManagedError::non_retryable(QuotaExceeded),
        Some("upstream_rejected") => ManagedError::non_retryable(UpstreamRejected),
        Some("upstream_failed") => ManagedError::non_retryable(UpstreamFailed),
        Some("upstream_unavailable") => ManagedError::retryable(UpstreamUnavailable),
        Some("model_unavailable") => ManagedError::non_retryable(ModelUnavailable),
        Some("job_not_found") => ManagedError::non_retryable(JobNotFound),
        _ => ManagedError::retryable(ControlPlaneUnavailable),
    }
}

impl ControlPlaneClient {
    pub(crate) fn new(base_url: String) -> Self {
        let http = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("failed to build control plane HTTP client");
        Self {
            http,
            base_url: base_url.trim_end_matches('/').to_string(),
        }
    }

    fn endpoint(&self, path: &str) -> String {
        format!("{}{}{}", self.base_url, CLIENT_API_PREFIX, path)
    }

    pub(crate) async fn login(
        &self,
        username: &str,
        password: &str,
    ) -> Result<TokensResponse, ManagedError> {
        const EVENT: &str = "managed.control_plane.login";
        let response = self
            .http
            .post(self.endpoint("/auth/login"))
            .json(&LoginBody { username, password })
            .send()
            .await
            .map_err(|err| map_transport_error(EVENT, &err))?;

        let status = response.status();
        if status.is_success() {
            info!(event = EVENT, status = status.as_u16(), "managed login ok");
            return response.json::<TokensResponse>().await.map_err(|_| {
                let err = ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable);
                warn!(
                    event = EVENT,
                    status = status.as_u16(),
                    code = err.code.as_str(),
                    "managed login decode failed"
                );
                err
            });
        }

        let wire_code = read_error_code(response).await;
        let err = match status {
            StatusCode::UNAUTHORIZED => {
                ManagedError::non_retryable(ManagedErrorCode::InvalidCredentials)
            }
            StatusCode::FORBIDDEN => map_forbidden_code(wire_code.as_deref(), false),
            StatusCode::BAD_REQUEST => {
                if wire_code.as_deref() == Some("invalid_credentials") {
                    ManagedError::non_retryable(ManagedErrorCode::InvalidCredentials)
                } else {
                    ManagedError::non_retryable(ManagedErrorCode::InvalidInput)
                }
            }
            StatusCode::TOO_MANY_REQUESTS => ManagedError::retryable(ManagedErrorCode::RateLimited),
            _ => ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable),
        };
        warn!(
            event = EVENT,
            status = status.as_u16(),
            code = err.code.as_str(),
            "managed login failed"
        );
        Err(err)
    }

    pub(crate) async fn refresh(
        &self,
        refresh_token: &Secret,
    ) -> Result<TokensResponse, ManagedError> {
        const EVENT: &str = "managed.control_plane.refresh";
        let response = self
            .http
            .post(self.endpoint("/auth/refresh"))
            .json(&RefreshBody {
                refresh_token: refresh_token.expose(),
            })
            .send()
            .await
            .map_err(|err| map_transport_error(EVENT, &err))?;

        let status = response.status();
        if status.is_success() {
            info!(event = EVENT, status = status.as_u16(), "managed refresh ok");
            return response.json::<TokensResponse>().await.map_err(|_| {
                let err = ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable);
                warn!(
                    event = EVENT,
                    status = status.as_u16(),
                    code = err.code.as_str(),
                    "managed refresh decode failed"
                );
                err
            });
        }

        let wire_code = read_error_code(response).await;
        let err = match status {
            StatusCode::UNAUTHORIZED => ManagedError::non_retryable(ManagedErrorCode::AuthExpired),
            StatusCode::FORBIDDEN => map_forbidden_code(wire_code.as_deref(), false),
            StatusCode::TOO_MANY_REQUESTS => ManagedError::retryable(ManagedErrorCode::RateLimited),
            _ => ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable),
        };
        warn!(
            event = EVENT,
            status = status.as_u16(),
            code = err.code.as_str(),
            "managed refresh failed"
        );
        Err(err)
    }

    pub(crate) async fn change_password(
        &self,
        access_token: &Secret,
        current_password: &str,
        new_password: &str,
    ) -> Result<TokensResponse, AuthedCallError> {
        const EVENT: &str = "managed.control_plane.change_password";
        let auth = bearer_header(access_token).map_err(AuthedCallError::Managed)?;
        let response = self
            .http
            .post(self.endpoint("/auth/change-password"))
            .header(AUTHORIZATION, auth)
            .json(&ChangePasswordBody {
                current_password,
                new_password,
            })
            .send()
            .await
            .map_err(|err| AuthedCallError::Managed(map_transport_error(EVENT, &err)))?;

        let status = response.status();
        if status.is_success() {
            info!(
                event = EVENT,
                status = status.as_u16(),
                "managed change_password ok"
            );
            return response.json::<TokensResponse>().await.map_err(|_| {
                let err = ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable);
                warn!(
                    event = EVENT,
                    status = status.as_u16(),
                    code = err.code.as_str(),
                    "managed change_password decode failed"
                );
                AuthedCallError::Managed(err)
            });
        }

        let wire_code = read_error_code(response).await;
        if status == StatusCode::UNAUTHORIZED {
            if wire_code.as_deref() == Some("wrong_password") {
                let err = ManagedError::non_retryable(ManagedErrorCode::WrongPassword);
                warn!(
                    event = EVENT,
                    status = status.as_u16(),
                    code = err.code.as_str(),
                    "managed change_password rejected"
                );
                return Err(AuthedCallError::Managed(err));
            }
            warn!(
                event = EVENT,
                status = status.as_u16(),
                code = ManagedErrorCode::AuthExpired.as_str(),
                "managed change_password access unauthorized"
            );
            return Err(AuthedCallError::AccessUnauthorized);
        }

        let err = match status {
            StatusCode::BAD_REQUEST => {
                if wire_code.as_deref() == Some("weak_password") {
                    ManagedError::non_retryable(ManagedErrorCode::WeakPassword)
                } else {
                    ManagedError::non_retryable(ManagedErrorCode::InvalidInput)
                }
            }
            StatusCode::FORBIDDEN => map_forbidden_code(wire_code.as_deref(), false),
            StatusCode::TOO_MANY_REQUESTS => ManagedError::retryable(ManagedErrorCode::RateLimited),
            _ => ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable),
        };
        warn!(
            event = EVENT,
            status = status.as_u16(),
            code = err.code.as_str(),
            "managed change_password failed"
        );
        Err(AuthedCallError::Managed(err))
    }

    pub(crate) async fn logout(&self, access_token: &Secret) -> LogoutOutcome {
        const EVENT: &str = "managed.control_plane.logout";
        let Ok(auth) = bearer_header(access_token) else {
            return LogoutOutcome::Completed;
        };
        match self
            .http
            .post(self.endpoint("/auth/logout"))
            .header(AUTHORIZATION, auth)
            .send()
            .await
        {
            Ok(response) => {
                let status = response.status();
                if status == StatusCode::UNAUTHORIZED {
                    let _ = read_error_code(response).await;
                    warn!(
                        event = EVENT,
                        status = status.as_u16(),
                        code = ManagedErrorCode::AuthExpired.as_str(),
                        "managed logout access unauthorized"
                    );
                    return LogoutOutcome::AccessUnauthorized;
                }
                info!(
                    event = EVENT,
                    status = status.as_u16(),
                    "managed logout request completed"
                );
                LogoutOutcome::Completed
            }
            Err(err) => {
                let _ = map_transport_error(EVENT, &err);
                LogoutOutcome::Completed
            }
        }
    }

    pub(crate) async fn runtime_config(
        &self,
        access_token: &Secret,
    ) -> Result<RuntimeConfigResponse, AuthedCallError> {
        const EVENT: &str = "managed.control_plane.runtime_config";
        let auth = bearer_header(access_token).map_err(AuthedCallError::Managed)?;
        let url = format!(
            "{}?adapters={}",
            self.endpoint("/runtime-config"),
            Adapter::query_value()
        );
        let response = self
            .http
            .get(url)
            .header(AUTHORIZATION, auth)
            .header(CACHE_CONTROL, HeaderValue::from_static("no-store"))
            .send()
            .await
            .map_err(|err| AuthedCallError::Managed(map_transport_error(EVENT, &err)))?;

        let status = response.status();
        if status.is_success() {
            info!(
                event = EVENT,
                status = status.as_u16(),
                "managed runtime_config ok"
            );
            return response.json::<RuntimeConfigResponse>().await.map_err(|_| {
                let err = ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable);
                warn!(
                    event = EVENT,
                    status = status.as_u16(),
                    code = err.code.as_str(),
                    "managed runtime_config decode failed"
                );
                AuthedCallError::Managed(err)
            });
        }

        if status == StatusCode::UNAUTHORIZED {
            let _ = read_error_code(response).await;
            warn!(
                event = EVENT,
                status = status.as_u16(),
                code = ManagedErrorCode::AuthExpired.as_str(),
                "managed runtime_config access unauthorized"
            );
            return Err(AuthedCallError::AccessUnauthorized);
        }

        let wire_code = read_error_code(response).await;
        let err = match status {
            StatusCode::FORBIDDEN => map_forbidden_code(wire_code.as_deref(), true),
            StatusCode::TOO_MANY_REQUESTS => ManagedError::retryable(ManagedErrorCode::RateLimited),
            _ => ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable),
        };
        warn!(
            event = EVENT,
            status = status.as_u16(),
            code = err.code.as_str(),
            "managed runtime_config failed"
        );
        Err(AuthedCallError::Managed(err))
    }

    pub(crate) async fn relay_file(
        &self,
        url: url::Url,
        timeout: Duration,
    ) -> Result<Response, ManagedError> {
        let error = || ManagedError::retryable(ManagedErrorCode::DownloadFailed);
        // Only consume tickets from this control plane, without forwarding session credentials.
        if !url.as_str().starts_with(&self.endpoint("/relay-files/")) {
            return Err(error());
        }
        let response = self
            .http
            .get(url)
            .timeout(timeout)
            .send()
            .await
            .map_err(|_| error())?;
        if response.status() != StatusCode::OK {
            return Err(error());
        }
        Ok(response)
    }

    pub(crate) fn relay_request(
        &self,
        method: Method,
        job_path: Option<&str>,
        access_token: &Secret,
        body: Option<&serde_json::Value>,
    ) -> Result<RequestBuilder, ManagedError> {
        let url = self.endpoint(&format!("/relay-jobs{}", job_path.unwrap_or_default()));
        let mut request = self.http.request(method, url)
            .header(AUTHORIZATION, bearer_header(access_token)?)
            .header(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if let Some(body) = body {
            request = request.timeout(RELAY_SUBMIT_TIMEOUT).json(body);
        }
        Ok(request)
    }

    pub(crate) async fn relay(
        &self,
        method: Method,
        job_path: Option<&str>,
        access_token: &Secret,
        body: Option<&serde_json::Value>,
    ) -> Result<Response, AuthedCallError> {
        const EVENT: &str = "managed.control_plane.relay";
        let response = self.relay_request(method, job_path, access_token, body)
            .map_err(AuthedCallError::Managed)?
            .send().await
            .map_err(|error| AuthedCallError::Managed(map_transport_error(EVENT, &error)))?;
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        if status == StatusCode::UNAUTHORIZED {
            return Err(AuthedCallError::AccessUnauthorized);
        }
        let code = read_error_code(response).await;
        let error = match status {
            StatusCode::FORBIDDEN => map_forbidden_code(code.as_deref(), true),
            StatusCode::TOO_MANY_REQUESTS => ManagedError::retryable(ManagedErrorCode::RateLimited),
            StatusCode::PAYLOAD_TOO_LARGE => ManagedError::non_retryable(ManagedErrorCode::InputTooLarge),
            StatusCode::NOT_FOUND if job_path.is_some() => {
                ManagedError::non_retryable(ManagedErrorCode::JobNotFound)
            }
            _ => relay_error(code.as_deref()),
        };
        Err(AuthedCallError::Managed(error))
    }

    pub(crate) async fn report_usage(
        &self,
        access_token: &Secret,
        events: &[UsageReportItem],
    ) -> Result<UsageReportResponse, AuthedCallError> {
        const EVENT: &str = "managed.control_plane.usage_report";
        let auth = bearer_header(access_token).map_err(AuthedCallError::Managed)?;
        #[derive(Serialize)]
        struct UsageReportBody<'a> {
            events: &'a [UsageReportItem],
        }
        let response = self
            .http
            .post(self.endpoint("/usage/report"))
            .header(AUTHORIZATION, auth)
            .header(CACHE_CONTROL, HeaderValue::from_static("no-store"))
            .json(&UsageReportBody { events })
            .send()
            .await
            .map_err(|err| AuthedCallError::Managed(map_transport_error(EVENT, &err)))?;

        let status = response.status();
        if status.is_success() {
            info!(
                event = EVENT,
                status = status.as_u16(),
                count = events.len(),
                "managed usage_report ok"
            );
            return response.json::<UsageReportResponse>().await.map_err(|_| {
                let err = ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable);
                warn!(
                    event = EVENT,
                    status = status.as_u16(),
                    code = err.code.as_str(),
                    "managed usage_report decode failed"
                );
                AuthedCallError::Managed(err)
            });
        }

        if status == StatusCode::UNAUTHORIZED {
            let _ = read_error_code(response).await;
            warn!(
                event = EVENT,
                status = status.as_u16(),
                code = ManagedErrorCode::AuthExpired.as_str(),
                "managed usage_report access unauthorized"
            );
            return Err(AuthedCallError::AccessUnauthorized);
        }

        let wire_code = read_error_code(response).await;
        let err = match status {
            StatusCode::BAD_REQUEST | StatusCode::PAYLOAD_TOO_LARGE => {
                ManagedError::non_retryable(ManagedErrorCode::InvalidInput)
            }
            StatusCode::FORBIDDEN => map_forbidden_code(wire_code.as_deref(), true),
            StatusCode::TOO_MANY_REQUESTS => ManagedError::retryable(ManagedErrorCode::RateLimited),
            _ => ManagedError::retryable(ManagedErrorCode::ControlPlaneUnavailable),
        };
        warn!(
            event = EVENT,
            status = status.as_u16(),
            code = err.code.as_str(),
            "managed usage_report failed"
        );
        Err(AuthedCallError::Managed(err))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_plane_url_ignores_runtime_override_in_release_mode() {
        assert_eq!(
            resolve_control_plane_base_url_with(None, Some("http://evil.invalid"), true),
            DEFAULT_CONTROL_PLANE_URL
        );
        assert_eq!(
            resolve_control_plane_base_url_with(
                Some("https://corp.example/"),
                Some("http://evil.invalid"),
                true
            ),
            "https://corp.example"
        );
        assert_eq!(
            resolve_control_plane_base_url_with(None, Some("http://127.0.0.1:9999/"), false),
            "http://127.0.0.1:9999"
        );
        assert_eq!(
            resolve_control_plane_base_url_with(
                Some("https://corp.example"),
                Some("http://127.0.0.1:9999"),
                false
            ),
            "http://127.0.0.1:9999"
        );
        assert_eq!(
            resolve_control_plane_base_url_with(None, None, false),
            DEFAULT_CONTROL_PLANE_URL
        );
    }
}
