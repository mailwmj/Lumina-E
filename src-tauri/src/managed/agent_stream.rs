use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use reqwest::header::CONTENT_TYPE;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::task::AbortHandle;
use tracing::instrument::WithSubscriber;
use tracing::{info, warn};
use url::Url;

use crate::ai::error::{map_reqwest_error, map_upstream_http_error};
use crate::ai::{build_route_headers, resolve_route_path};
use crate::managed::{
    Adapter, AgentStreamEvent, ManagedError, ManagedErrorCode, ManagedState, Route,
};

const STREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const STREAM_READ_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_SSE_LINE_BUFFER_BYTES: usize = 16 * 1024 * 1024;
const MAX_SSE_PENDING_DATA_BYTES: usize = 4 * 1024 * 1024;

const ALLOWED_TOP_LEVEL_FIELDS: [&str; 5] = ["id", "object", "created", "choices", "usage"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningParam {
    #[default]
    ReasoningEffort,
    Thinking,
    None,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TextRequestProfile {
    pub reasoning_param: ReasoningParam,
}

impl TextRequestProfile {
    pub fn from_route_value(raw: &Value) -> Self {
        let reasoning_param = raw
            .get("reasoning_param")
            .and_then(Value::as_str)
            .map(|value| value.trim().to_ascii_lowercase())
            .map(|value| match value.as_str() {
                "thinking" => ReasoningParam::Thinking,
                "none" => ReasoningParam::None,
                _ => ReasoningParam::ReasoningEffort,
            })
            .unwrap_or_default();
        Self { reasoning_param }
    }

    pub fn apply_to_chat_body(&self, body: &mut Map<String, Value>) {
        match self.reasoning_param {
            ReasoningParam::ReasoningEffort => {
                body.remove("thinking");
                let empty_or_null = match body.get("reasoning_effort") {
                    Some(Value::Null) => true,
                    Some(Value::String(s)) => s.trim().is_empty(),
                    _ => false,
                };
                if empty_or_null {
                    body.remove("reasoning_effort");
                }
            }
            ReasoningParam::Thinking => {
                let active_effort = body
                    .get("reasoning_effort")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if active_effort.is_some_and(|effort| !effort.eq_ignore_ascii_case("none")) {
                    body.insert("thinking".to_string(), json!({ "type": "enabled" }));
                } else {
                    body.remove("thinking");
                }
            }
            ReasoningParam::None => {
                body.remove("reasoning_effort");
                body.remove("thinking");
                body.remove("reasoning");
            }
        }
    }
}

pub fn resolve_chat_completions_url(base_url: &Url) -> Result<Url, ManagedError> {
    resolve_route_path(base_url, "chat/completions")
}

fn extract_embedded_http_status(payload: &Value) -> StatusCode {
    for pointer in [
        "/error/http_status",
        "/error/status",
        "/error/status_code",
        "/error/code",
        "/http_status",
        "/status",
    ] {
        if let Some(raw) = payload.pointer(pointer).and_then(Value::as_u64) {
            if (400..=599).contains(&raw) {
                if let Ok(code) = StatusCode::from_u16(raw as u16) {
                    return code;
                }
            }
        }
    }
    StatusCode::OK
}

pub fn map_in_body_upstream_error(payload: &Value) -> ManagedError {
    let status = extract_embedded_http_status(payload);
    map_upstream_http_error(status, Some(payload), false)
}

fn sanitize_chat_completion_value(
    value: Value,
    public_model_id: &str,
) -> Result<Value, ManagedError> {
    let Value::Object(mut map) = value else {
        return Err(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
    };

    if map.get("error").is_some_and(|v| !v.is_null()) {
        return Err(map_in_body_upstream_error(&Value::Object(map)));
    }

    let mut sanitized = Map::with_capacity(6);
    for key in ALLOWED_TOP_LEVEL_FIELDS {
        if let Some(field) = map.remove(key) {
            sanitized.insert(key.to_string(), field);
        }
    }
    sanitized.insert(
        "model".to_string(),
        Value::String(public_model_id.to_string()),
    );
    Ok(Value::Object(sanitized))
}

fn is_event_stream(content_type: Option<&str>) -> bool {
    content_type
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .is_some_and(|mime| mime.eq_ignore_ascii_case("text/event-stream"))
}

struct SseStepOutcome {
    output_batch: String,
    done: bool,
    error: Option<ManagedError>,
}

struct SseProcessor {
    public_model_id: String,
    raw_buf: Vec<u8>,
    pending_data: Vec<String>,
    pending_data_bytes: usize,
    current_event_is_error: bool,
}

impl SseProcessor {
    fn new(public_model_id: String) -> Self {
        Self {
            public_model_id,
            raw_buf: Vec::new(),
            pending_data: Vec::new(),
            pending_data_bytes: 0,
            current_event_is_error: false,
        }
    }

    fn push_bytes(&mut self, bytes: &[u8]) -> SseStepOutcome {
        let mut outcome = SseStepOutcome {
            output_batch: String::new(),
            done: false,
            error: None,
        };

        if self.raw_buf.len().saturating_add(bytes.len()) > MAX_SSE_LINE_BUFFER_BYTES {
            outcome.error = Some(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
            return outcome;
        }
        self.raw_buf.extend_from_slice(bytes);

        let mut start = 0usize;
        while let Some(rel_nl) = self.raw_buf[start..].iter().position(|&b| b == b'\n') {
            let nl_pos = start + rel_nl;
            let mut line_end = nl_pos;
            if line_end > start && self.raw_buf[line_end - 1] == b'\r' {
                line_end -= 1;
            }
            let line_bytes = &self.raw_buf[start..line_end];
            start = nl_pos + 1;

            let Ok(line) = std::str::from_utf8(line_bytes) else {
                outcome.error = Some(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
                self.raw_buf.clear();
                return outcome;
            };

            let line_owned = line.to_string();
            self.process_line(&line_owned, &mut outcome);
            if outcome.done || outcome.error.is_some() {
                self.raw_buf.clear();
                return outcome;
            }
        }

        if start > 0 {
            self.raw_buf.drain(..start);
        }
        outcome
    }

    fn finish(&mut self) -> SseStepOutcome {
        let mut outcome = SseStepOutcome {
            output_batch: String::new(),
            done: false,
            error: None,
        };

        if !self.raw_buf.is_empty() {
            let mut tail = std::mem::take(&mut self.raw_buf);
            if tail.last() == Some(&b'\r') {
                tail.pop();
            }
            match String::from_utf8(tail) {
                Ok(line) => {
                    self.process_line(&line, &mut outcome);
                    if outcome.done || outcome.error.is_some() {
                        return outcome;
                    }
                }
                Err(_) => {
                    outcome.error =
                        Some(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
                    return outcome;
                }
            }
        }

        if !self.pending_data.is_empty() {
            self.flush_pending_data(&mut outcome);
        }

        outcome
    }

    fn process_line(&mut self, line: &str, outcome: &mut SseStepOutcome) {
        if line.is_empty() {
            if !self.pending_data.is_empty() {
                self.flush_pending_data(outcome);
            }
            self.current_event_is_error = false;
            return;
        }

        if line.starts_with(':') {
            return;
        }

        if let Some(event_name) = line.strip_prefix("event:") {
            self.current_event_is_error = event_name.trim().eq_ignore_ascii_case("error");
            return;
        }

        if let Some(raw_data) = line.strip_prefix("data:") {
            let payload = raw_data.strip_prefix(' ').unwrap_or(raw_data).trim();
            if payload.is_empty() {
                return;
            }

            if self.pending_data.is_empty() {
                if payload == "[DONE]" {
                    outcome.output_batch.push_str("data: [DONE]\n\n");
                    outcome.done = true;
                    return;
                }

                if let Ok(parsed) = serde_json::from_str::<Value>(payload) {
                    self.handle_parsed_frame(parsed, outcome);
                    return;
                }
            }

            if self.pending_data_bytes.saturating_add(payload.len()) > MAX_SSE_PENDING_DATA_BYTES {
                outcome.error = Some(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
                return;
            }
            self.pending_data_bytes += payload.len();
            self.pending_data.push(payload.to_string());
        }
    }

    fn flush_pending_data(&mut self, outcome: &mut SseStepOutcome) {
        let joined = self.pending_data.join("\n");
        self.pending_data.clear();
        self.pending_data_bytes = 0;

        let trimmed = joined.trim();
        if trimmed.is_empty() {
            return;
        }
        if trimmed == "[DONE]" {
            outcome.output_batch.push_str("data: [DONE]\n\n");
            outcome.done = true;
            return;
        }
        match serde_json::from_str::<Value>(trimmed) {
            Ok(parsed) => self.handle_parsed_frame(parsed, outcome),
            Err(_) => {
                outcome.error = Some(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
            }
        }
    }

    fn handle_parsed_frame(&mut self, parsed: Value, outcome: &mut SseStepOutcome) {
        if self.current_event_is_error {
            outcome.error = Some(map_in_body_upstream_error(&parsed));
            return;
        }
        match sanitize_chat_completion_value(parsed, &self.public_model_id) {
            Ok(sanitized) => match serde_json::to_string(&sanitized) {
                Ok(serialized) => {
                    outcome.output_batch.push_str("data: ");
                    outcome.output_batch.push_str(&serialized);
                    outcome.output_batch.push_str("\n\n");
                }
                Err(_) => {
                    outcome.error =
                        Some(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
                }
            },
            Err(err) => {
                outcome.error = Some(err);
            }
        }
    }
}

struct EmitterInner {
    sink: Box<dyn FnMut(AgentStreamEvent) -> bool + Send>,
    closed: bool,
}

struct StreamEmitter {
    inner: Mutex<EmitterInner>,
}

impl StreamEmitter {
    fn new<F>(sink: F) -> Self
    where
        F: FnMut(AgentStreamEvent) -> bool + Send + 'static,
    {
        Self {
            inner: Mutex::new(EmitterInner {
                sink: Box::new(sink),
                closed: false,
            }),
        }
    }

    fn emit_non_terminal(&self, event: AgentStreamEvent) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.closed {
            return false;
        }
        if !(guard.sink)(event) {
            guard.closed = true;
            return false;
        }
        true
    }

    fn emit_terminal(&self, event: AgentStreamEvent) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.closed {
            return false;
        }
        guard.closed = true;
        let _ = (guard.sink)(event);
        true
    }
}

struct ActiveStream {
    token: u64,
    abort_handle: AbortHandle,
    emitter: Arc<StreamEmitter>,
}

static NEXT_STREAM_TOKEN: AtomicU64 = AtomicU64::new(1);
static ACTIVE_STREAMS: OnceLock<Mutex<HashMap<String, ActiveStream>>> = OnceLock::new();

fn active_streams() -> &'static Mutex<HashMap<String, ActiveStream>> {
    ACTIVE_STREAMS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct ActiveStreamGuard {
    request_id: String,
    token: u64,
}

impl ActiveStreamGuard {
    fn remove_now(&self) {
        let mut guard = active_streams().lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .get(&self.request_id)
            .is_some_and(|entry| entry.token == self.token)
        {
            guard.remove(&self.request_id);
        }
    }
}

impl Drop for ActiveStreamGuard {
    fn drop(&mut self) {
        self.remove_now();
    }
}

fn build_streaming_client() -> Result<reqwest::Client, ManagedError> {
    reqwest::Client::builder()
        .connect_timeout(STREAM_CONNECT_TIMEOUT)
        .read_timeout(STREAM_READ_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| ManagedError::retryable(ManagedErrorCode::UpstreamError))
}

fn prepare_upstream_body(body_json: &str, route: &Route) -> Result<Value, ManagedError> {
    let parsed: Value = serde_json::from_str(body_json)
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::InvalidInput))?;
    let Value::Object(mut obj) = parsed else {
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    };

    obj.insert(
        "model".to_string(),
        Value::String(route.upstream_model_id.clone()),
    );
    let profile = TextRequestProfile::from_route_value(&route.request_profile);
    profile.apply_to_chat_body(&mut obj);
    Ok(Value::Object(obj))
}

async fn run_stream_task(
    request_id: String,
    token: u64,
    public_model_id: String,
    endpoint: Url,
    headers: reqwest::header::HeaderMap,
    request_body: Value,
    emitter: Arc<StreamEmitter>,
) {
    let guard = ActiveStreamGuard {
        request_id: request_id.clone(),
        token,
    };

    info!(
        request_id = request_id.as_str(),
        stage = "start",
        "starting agent chat stream"
    );

    let client = match build_streaming_client() {
        Ok(client) => client,
        Err(err) => {
            warn!(
                request_id = request_id.as_str(),
                stage = "client_init",
                code = err.code.as_str(),
                "agent chat stream client init failed"
            );
            guard.remove_now();
            emitter.emit_terminal(AgentStreamEvent::Failed { error: err });
            return;
        }
    };

    let mut response = match client
        .post(endpoint)
        .headers(headers)
        .json(&request_body)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            let mapped = map_reqwest_error(&err);
            warn!(
                request_id = request_id.as_str(),
                stage = "transport",
                code = mapped.code.as_str(),
                "agent chat stream transport error"
            );
            guard.remove_now();
            emitter.emit_terminal(AgentStreamEvent::Failed { error: mapped });
            return;
        }
    };

    let status = response.status();
    let status_u16 = status.as_u16();
    let raw_content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    if !status.is_success() {
        let raw_body = response.text().await.ok();
        let parsed_body = raw_body
            .as_deref()
            .and_then(|text| serde_json::from_str::<Value>(text).ok());
        let mapped = map_upstream_http_error(status, parsed_body.as_ref(), false);
        warn!(
            request_id = request_id.as_str(),
            stage = "upstream_http",
            status = status_u16,
            code = mapped.code.as_str(),
            "agent chat stream upstream HTTP error"
        );
        guard.remove_now();
        emitter.emit_terminal(AgentStreamEvent::Failed { error: mapped });
        return;
    }

    if is_event_stream(raw_content_type.as_deref()) {
        info!(
            request_id = request_id.as_str(),
            stage = "head",
            status = status_u16,
            "agent chat stream SSE head received"
        );
        if !emitter.emit_non_terminal(AgentStreamEvent::Head {
            status: status_u16,
            content_type: "text/event-stream; charset=utf-8".to_string(),
        }) {
            return;
        }

        let mut processor = SseProcessor::new(public_model_id);
        loop {
            match response.chunk().await {
                Ok(Some(bytes)) => {
                    let step = processor.push_bytes(&bytes);
                    if !step.output_batch.is_empty()
                        && !emitter.emit_non_terminal(AgentStreamEvent::Chunk {
                            text: step.output_batch,
                        })
                    {
                        return;
                    }
                    if let Some(err) = step.error {
                        warn!(
                            request_id = request_id.as_str(),
                            stage = "stream_error",
                            status = status_u16,
                            code = err.code.as_str(),
                            "agent chat stream terminated by error frame"
                        );
                        drop(response);
                        guard.remove_now();
                        emitter.emit_terminal(AgentStreamEvent::Failed { error: err });
                        return;
                    }
                    if step.done {
                        info!(
                            request_id = request_id.as_str(),
                            stage = "end",
                            status = status_u16,
                            "agent chat stream completed"
                        );
                        drop(response);
                        guard.remove_now();
                        emitter.emit_terminal(AgentStreamEvent::End);
                        return;
                    }
                }
                Ok(None) => {
                    let tail = processor.finish();
                    if !tail.output_batch.is_empty()
                        && !emitter.emit_non_terminal(AgentStreamEvent::Chunk {
                            text: tail.output_batch,
                        })
                    {
                        return;
                    }
                    if let Some(err) = tail.error {
                        warn!(
                            request_id = request_id.as_str(),
                            stage = "stream_error",
                            status = status_u16,
                            code = err.code.as_str(),
                            "agent chat stream failed on trailing frame"
                        );
                        guard.remove_now();
                        emitter.emit_terminal(AgentStreamEvent::Failed { error: err });
                        return;
                    }
                    info!(
                        request_id = request_id.as_str(),
                        stage = "end",
                        status = status_u16,
                        "agent chat stream completed at EOF"
                    );
                    guard.remove_now();
                    emitter.emit_terminal(AgentStreamEvent::End);
                    return;
                }
                Err(err) => {
                    let mapped = map_reqwest_error(&err);
                    warn!(
                        request_id = request_id.as_str(),
                        stage = "stream_read",
                        status = status_u16,
                        code = mapped.code.as_str(),
                        "agent chat stream read error"
                    );
                    drop(response);
                    guard.remove_now();
                    emitter.emit_terminal(AgentStreamEvent::Failed { error: mapped });
                    return;
                }
            }
        }
    } else {
        let body_bytes = match response.bytes().await {
            Ok(bytes) => bytes,
            Err(err) => {
                let mapped = map_reqwest_error(&err);
                warn!(
                    request_id = request_id.as_str(),
                    stage = "response_read",
                    status = status_u16,
                    code = mapped.code.as_str(),
                    "agent chat non-stream read error"
                );
                guard.remove_now();
                emitter.emit_terminal(AgentStreamEvent::Failed { error: mapped });
                return;
            }
        };

        let parsed: Value = match serde_json::from_slice(&body_bytes) {
            Ok(value) => value,
            Err(_) => {
                let err = ManagedError::non_retryable(ManagedErrorCode::UpstreamError);
                warn!(
                    request_id = request_id.as_str(),
                    stage = "response_parse",
                    status = status_u16,
                    code = err.code.as_str(),
                    "agent chat non-stream JSON decode failed"
                );
                guard.remove_now();
                emitter.emit_terminal(AgentStreamEvent::Failed { error: err });
                return;
            }
        };

        let sanitized = match sanitize_chat_completion_value(parsed, &public_model_id) {
            Ok(value) => value,
            Err(err) => {
                warn!(
                    request_id = request_id.as_str(),
                    stage = "response_error",
                    status = status_u16,
                    code = err.code.as_str(),
                    "agent chat non-stream JSON contained error"
                );
                guard.remove_now();
                emitter.emit_terminal(AgentStreamEvent::Failed { error: err });
                return;
            }
        };

        let serialized = match serde_json::to_string(&sanitized) {
            Ok(text) => text,
            Err(_) => {
                let err = ManagedError::non_retryable(ManagedErrorCode::UpstreamError);
                warn!(
                    request_id = request_id.as_str(),
                    stage = "response_encode",
                    status = status_u16,
                    code = err.code.as_str(),
                    "agent chat non-stream JSON encode failed"
                );
                guard.remove_now();
                emitter.emit_terminal(AgentStreamEvent::Failed { error: err });
                return;
            }
        };

        info!(
            request_id = request_id.as_str(),
            stage = "head",
            status = status_u16,
            "agent chat non-stream head received"
        );
        if !emitter.emit_non_terminal(AgentStreamEvent::Head {
            status: status_u16,
            content_type: "application/json".to_string(),
        }) {
            return;
        }
        if !emitter.emit_non_terminal(AgentStreamEvent::Chunk { text: serialized }) {
            return;
        }
        info!(
            request_id = request_id.as_str(),
            stage = "end",
            status = status_u16,
            "agent chat non-stream completed"
        );
        guard.remove_now();
        emitter.emit_terminal(AgentStreamEvent::End);
    }
}

pub async fn start_agent_chat_stream<F>(
    state: &ManagedState,
    request_id: String,
    public_model_id: String,
    body_json: String,
    on_event: F,
) -> Result<(), ManagedError>
where
    F: FnMut(AgentStreamEvent) -> bool + Send + 'static,
{
    let request_id = request_id.trim().to_string();
    let public_model_id = public_model_id.trim().to_string();
    if request_id.is_empty() || public_model_id.is_empty() {
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    }

    let snapshot = state.route(&public_model_id).await?;
    let route = snapshot.route;
    if route.adapter != Adapter::OpenaiChat {
        return Err(ManagedError::non_retryable(
            ManagedErrorCode::ModelUnavailable,
        ));
    }

    let request_body = prepare_upstream_body(&body_json, &route)?;
    let endpoint = resolve_chat_completions_url(&route.base_url)?;
    let headers = build_route_headers(&route)?;

    let emitter = Arc::new(StreamEmitter::new(on_event));
    let token = NEXT_STREAM_TOKEN.fetch_add(1, Ordering::SeqCst);
    let dispatch = tracing::dispatcher::get_default(|d| d.clone());

    let mut table = active_streams().lock().unwrap_or_else(|e| e.into_inner());
    if table.contains_key(&request_id) {
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    }

    let task_request_id = request_id.clone();
    let task_emitter = Arc::clone(&emitter);
    let handle = tokio::spawn(
        run_stream_task(
            task_request_id,
            token,
            public_model_id,
            endpoint,
            headers,
            request_body,
            task_emitter,
        )
        .with_subscriber(dispatch),
    );

    table.insert(
        request_id,
        ActiveStream {
            token,
            abort_handle: handle.abort_handle(),
            emitter,
        },
    );

    Ok(())
}

pub fn cancel_agent_chat_stream(request_id: &str) -> bool {
    let trimmed = request_id.trim();
    if trimmed.is_empty() {
        return false;
    }

    let removed = {
        let mut table = active_streams().lock().unwrap_or_else(|e| e.into_inner());
        table.remove(trimmed)
    };

    if let Some(entry) = removed {
        info!(
            request_id = trimmed,
            stage = "cancel",
            code = ManagedErrorCode::Cancelled.as_str(),
            "agent chat stream cancelled"
        );
        entry.emitter.emit_terminal(AgentStreamEvent::Failed {
            error: ManagedError::non_retryable(ManagedErrorCode::Cancelled),
        });
        entry.abort_handle.abort();
        true
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::managed::types::Adapter;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::{mpsc, oneshot};
    use tracing::instrument::WithSubscriber;

    const SENTINEL_KEY: &str = "test-key-SENTINEL-l4-9f8e7d";
    const SENTINEL_EXTRA_HDR: &str = "test-hdr-SENTINEL-l4-2c3d4e";
    const SENTINEL_UPSTREAM_MODEL: &str = "upstream-model-SENTINEL-l4-chat";
    const SENTINEL_BRAND: &str = "brand-SENTINEL-l4-vendor";
    const SENTINEL_DOMAIN: &str = "upstream.invalid";

    #[derive(Clone, Default)]
    struct LogCaptureWriter {
        buf: Arc<Mutex<Vec<u8>>>,
    }

    impl LogCaptureWriter {
        fn snapshot(&self) -> Vec<u8> {
            self.buf.lock().unwrap().clone()
        }
    }

    impl std::io::Write for LogCaptureWriter {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            self.buf.lock().unwrap().extend_from_slice(data);
            Ok(data.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for LogCaptureWriter {
        type Writer = Self;

        fn make_writer(&'a self) -> Self::Writer {
            self.clone()
        }
    }

    fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
        !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
    }

    fn assert_no_sentinels(bytes: &[u8], context: &str) {
        for sentinel in [
            SENTINEL_KEY,
            SENTINEL_EXTRA_HDR,
            SENTINEL_UPSTREAM_MODEL,
            SENTINEL_BRAND,
            SENTINEL_DOMAIN,
        ] {
            assert!(
                !contains_bytes(bytes, sentinel.as_bytes()),
                "{context} leaked sentinel `{sentinel}`: {}",
                String::from_utf8_lossy(bytes)
            );
        }
    }

    fn tokens_json() -> String {
        json!({
            "access_token": "access-l4",
            "access_expires_at": "2099-01-01T00:00:00Z",
            "refresh_token": "refresh-l4",
            "refresh_expires_at": "2099-01-01T00:00:00Z",
            "account": {
                "user_id": "u-l4",
                "username": "alice",
                "display_name": "Alice",
                "enterprise_name": "Acme",
                "must_change_password": false
            }
        })
        .to_string()
    }

    fn chat_model_entry(
        public_model_id: &str,
        base_url: &str,
        auth_type: &str,
        request_profile: Value,
    ) -> Value {
        json!({
            "public_model_id": public_model_id,
            "display_name": "Studio Chat",
            "capability": "text",
            "sort_order": 1,
            "supports_vision": true,
            "supports_tools": true,
            "route": {
                "revision": "rev-l4-1",
                "adapter_type": "openai_chat",
                "base_url": base_url,
                "auth_type": auth_type,
                "api_key": SENTINEL_KEY,
                "upstream_model_id": SENTINEL_UPSTREAM_MODEL,
                "extra_headers": { "x-custom-secret": SENTINEL_EXTRA_HDR },
                "request_profile": request_profile
            }
        })
    }

    async fn setup_managed_state(
        cp_server: &mut mockito::ServerGuard,
        models: Value,
    ) -> ManagedState {
        let _login = cp_server
            .mock("POST", "/api/v1/client/auth/login")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(tokens_json())
            .create_async()
            .await;

        let config_path = format!(
            "/api/v1/client/runtime-config?adapters={}",
            Adapter::query_value()
        );
        let _cfg = cp_server
            .mock("GET", config_path.as_str())
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "config_version": 1,
                    "ttl_seconds": 900,
                    "models": models
                })
                .to_string(),
            )
            .create_async()
            .await;

        let state = ManagedState::with_base_url(cp_server.url());
        state.login("alice", "pass").await.unwrap();
        state
    }

    async fn collect_all_events(
        mut rx: mpsc::UnboundedReceiver<AgentStreamEvent>,
    ) -> Vec<AgentStreamEvent> {
        let mut events = Vec::new();
        while let Some(evt) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("timed out waiting for stream event")
        {
            let terminal = matches!(evt, AgentStreamEvent::End | AgentStreamEvent::Failed { .. });
            events.push(evt);
            if terminal {
                break;
            }
        }
        events
    }

    fn parse_sse_data_payloads(concatenated: &str) -> Vec<String> {
        concatenated
            .lines()
            .filter_map(|line| line.strip_prefix("data:"))
            .map(|payload| payload.trim().to_string())
            .filter(|payload| !payload.is_empty())
            .collect()
    }

    async fn read_http_request_head(socket: &mut tokio::net::TcpStream) -> String {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            let n = socket.read(&mut chunk).await.expect("read request");
            assert!(n > 0, "unexpected EOF reading request");
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    // Acceptance 1: streaming SSE rewrites model, strips extra top-level fields (provider/system_fingerprint),
    // preserves choices (including reasoning_content) & usage (null intermediate + nested details on final frame) verbatim
    #[tokio::test]
    async fn streaming_rewrites_model_strips_extra_top_level_fields_and_preserves_choices() {
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;

        let frame1 = json!({
            "id": "chatcmpl-1",
            "object": "chat.completion.chunk",
            "created": 1700000001,
            "model": SENTINEL_UPSTREAM_MODEL,
            "provider": SENTINEL_BRAND,
            "system_fingerprint": "fp_SENTINEL_123",
            "service_tier": "scale",
            "choices": [{
                "index": 0,
                "delta": {
                    "role": "assistant",
                    "reasoning_content": "先分析构图和光影层次。",
                    "content": ""
                },
                "finish_reason": null
            }],
            "usage": null
        });
        let frame2 = json!({
            "id": "chatcmpl-1",
            "object": "chat.completion.chunk",
            "created": 1700000001,
            "model": SENTINEL_UPSTREAM_MODEL,
            "provider": SENTINEL_BRAND,
            "system_fingerprint": "fp_SENTINEL_123",
            "choices": [{
                "index": 0,
                "delta": { "content": "Hello, world!" },
                "finish_reason": "stop"
            }],
            "usage": {
                "prompt_tokens": 120,
                "completion_tokens": 48,
                "total_tokens": 168,
                "prompt_tokens_details": { "cached_tokens": 64 },
                "completion_tokens_details": { "reasoning_tokens": 22 }
            }
        });

        let sse_body = format!(
            ": {SENTINEL_BRAND} KEEPALIVE\n\ndata: {frame1}\n\ndata: {frame2}\n\ndata: [DONE]\n\n"
        );

        let mock = upstream
            .mock("POST", "/v1/chat/completions")
            .with_status(200)
            .with_header("content-type", "text/event-stream; charset=utf-8")
            .with_body(sse_body)
            .expect(1)
            .create_async()
            .await;

        let state = setup_managed_state(
            &mut cp_server,
            json!([chat_model_entry(
                "studio-chat-1",
                &format!("{}/v1", upstream.url()),
                "bearer",
                json!({ "reasoning_param": "thinking" })
            )]),
        )
        .await;

        let (tx, rx) = mpsc::unbounded_channel();
        start_agent_chat_stream(
            &state,
            "req-a1".to_string(),
            "studio-chat-1".to_string(),
            json!({
                "model": "client-supplied-model",
                "stream": true,
                "reasoning_effort": "high",
                "messages": [{ "role": "user", "content": "hi" }]
            })
            .to_string(),
            move |evt| tx.send(evt).is_ok(),
        )
        .await
        .expect("stream start ok");

        let events = collect_all_events(rx).await;
        mock.assert_async().await;

        assert!(
            matches!(
                events.first(),
                Some(AgentStreamEvent::Head { status: 200, content_type })
                if content_type.starts_with("text/event-stream")
            ),
            "expected Head 200 text/event-stream, got {events:?}"
        );
        assert_eq!(events.last(), Some(&AgentStreamEvent::End));

        let mut combined = String::new();
        for evt in &events {
            let serialized = serde_json::to_vec(evt).unwrap();
            assert_no_sentinels(&serialized, "streaming event");
            assert!(
                !String::from_utf8_lossy(&serialized).contains("system_fingerprint"),
                "system_fingerprint must be stripped"
            );
            assert!(
                !String::from_utf8_lossy(&serialized).contains("service_tier"),
                "service_tier must be stripped"
            );
            if let AgentStreamEvent::Chunk { text } = evt {
                combined.push_str(text);
            }
        }

        let payloads = parse_sse_data_payloads(&combined);
        assert_eq!(payloads.len(), 3, "expected 2 json frames + [DONE], got {payloads:?}");
        assert_eq!(payloads[2], "[DONE]");

        let parsed1: Value = serde_json::from_str(&payloads[0]).unwrap();
        let parsed2: Value = serde_json::from_str(&payloads[1]).unwrap();
        assert_eq!(parsed1["model"], "studio-chat-1");
        assert_eq!(parsed2["model"], "studio-chat-1");
        assert_eq!(parsed1["choices"], frame1["choices"]);
        assert_eq!(parsed2["choices"], frame2["choices"]);
        assert_eq!(parsed1["usage"], Value::Null);
        assert_eq!(parsed2["usage"], frame2["usage"]);
        assert!(parsed1.get("provider").is_none());
        assert!(parsed1.get("system_fingerprint").is_none());
        assert!(!active_streams().lock().unwrap().contains_key("req-a1"));
    }

    // Acceptance 1b: 2xx non-streaming JSON also whitelists fields and rewrites model
    #[tokio::test]
    async fn non_streaming_json_rewrites_model_and_strips_extra_fields() {
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;

        let upstream_json = json!({
            "id": "chatcmpl-nonstream",
            "object": "chat.completion",
            "created": 1700000002,
            "model": SENTINEL_UPSTREAM_MODEL,
            "provider": SENTINEL_BRAND,
            "system_fingerprint": "fp_SENTINEL",
            "choices": [{
                "index": 0,
                "message": { "role": "assistant", "content": "plain reply" },
                "finish_reason": "stop"
            }],
            "usage": { "prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5 }
        });

        let mock = upstream
            .mock("POST", "/v1/chat/completions")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(upstream_json.to_string())
            .expect(1)
            .create_async()
            .await;

        let state = setup_managed_state(
            &mut cp_server,
            json!([chat_model_entry(
                "studio-chat-1",
                &format!("{}/v1", upstream.url()),
                "bearer",
                json!({})
            )]),
        )
        .await;

        let (tx, rx) = mpsc::unbounded_channel();
        start_agent_chat_stream(
            &state,
            "req-nonstream".to_string(),
            "studio-chat-1".to_string(),
            json!({
                "model": "ignored",
                "stream": false,
                "messages": [{ "role": "user", "content": "hi" }]
            })
            .to_string(),
            move |evt| tx.send(evt).is_ok(),
        )
        .await
        .expect("stream start ok");

        let events = collect_all_events(rx).await;
        mock.assert_async().await;

        assert_eq!(events.len(), 3, "expected Head + Chunk + End, got {events:?}");
        assert!(matches!(
            &events[0],
            AgentStreamEvent::Head { status: 200, content_type }
            if content_type.starts_with("application/json")
        ));
        let AgentStreamEvent::Chunk { text } = &events[1] else {
            panic!("expected Chunk, got {:?}", events[1]);
        };
        assert_eq!(events[2], AgentStreamEvent::End);

        assert_no_sentinels(text.as_bytes(), "non-streaming json chunk");
        let parsed: Value = serde_json::from_str(text).unwrap();
        assert_eq!(parsed["model"], "studio-chat-1");
        assert_eq!(parsed["choices"], upstream_json["choices"]);
        assert_eq!(parsed["usage"], upstream_json["usage"]);
        assert!(parsed.get("provider").is_none());
        assert!(parsed.get("system_fingerprint").is_none());
    }

    // Acceptance 2: HTTP 200 mid-stream error emits Failed, stops Chunks, leaks nothing, closes upstream
    #[tokio::test]
    async fn http_200_mid_stream_error_emits_failed_stops_chunks_and_closes_upstream() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let request_count = Arc::new(AtomicUsize::new(0));
        let request_count_srv = Arc::clone(&request_count);
        let (closed_tx, closed_rx) = oneshot::channel::<bool>();

        let server_task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            request_count_srv.fetch_add(1, Ordering::SeqCst);
            let _req = read_http_request_head(&mut socket).await;

            let head = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream\r\n",
                "Transfer-Encoding: chunked\r\n",
                "\r\n"
            );
            socket.write_all(head.as_bytes()).await.unwrap();

            let frame1 = format!(
                "data: {}\n\n",
                json!({
                    "id": "c1",
                    "object": "chat.completion.chunk",
                    "created": 1,
                    "model": SENTINEL_UPSTREAM_MODEL,
                    "system_fingerprint": "fp_SENTINEL",
                    "choices": [{"index": 0, "delta": {"content": "part1"}, "finish_reason": null}],
                    "usage": null
                })
            );
            let chunk1 = format!("{:x}\r\n{}\r\n", frame1.len(), frame1);
            socket.write_all(chunk1.as_bytes()).await.unwrap();
            socket.flush().await.unwrap();

            let err_frame = format!(
                "data: {}\n\n",
                json!({
                    "error": {
                        "message": format!("upstream backend {SENTINEL_DOMAIN} failed with {SENTINEL_BRAND}"),
                        "type": "rate_limit_error",
                        "code": "rate_limit_exceeded"
                    }
                })
            );
            let chunk2 = format!("{:x}\r\n{}\r\n", err_frame.len(), err_frame);
            socket.write_all(chunk2.as_bytes()).await.unwrap();
            socket.flush().await.unwrap();

            let mut probe = [0u8; 16];
            let closed = match tokio::time::timeout(Duration::from_secs(3), socket.read(&mut probe))
                .await
            {
                Ok(Ok(0)) | Ok(Err(_)) => true,
                _ => false,
            };
            let _ = closed_tx.send(closed);
        });

        let mut cp_server = mockito::Server::new_async().await;
        let state = setup_managed_state(
            &mut cp_server,
            json!([chat_model_entry(
                "studio-chat-1",
                &format!("http://{addr}/v1"),
                "bearer",
                json!({})
            )]),
        )
        .await;

        let (tx, mut rx) = mpsc::unbounded_channel();
        start_agent_chat_stream(
            &state,
            "req-a2".to_string(),
            "studio-chat-1".to_string(),
            json!({
                "model": "x",
                "stream": true,
                "messages": [{ "role": "user", "content": "hi" }]
            })
            .to_string(),
            move |evt| tx.send(evt).is_ok(),
        )
        .await
        .expect("stream start ok");

        let mut events = Vec::new();
        while let Some(evt) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("event timeout")
        {
            let is_terminal = matches!(evt, AgentStreamEvent::End | AgentStreamEvent::Failed { .. });
            events.push(evt);
            if is_terminal {
                break;
            }
        }

        assert!(rx.try_recv().is_err(), "no events may arrive after Failed");

        let failed_idx = events
            .iter()
            .position(|e| matches!(e, AgentStreamEvent::Failed { .. }))
            .expect("expected Failed event");
        assert_eq!(failed_idx, events.len() - 1, "Failed must be final event");
        assert!(
            matches!(
                &events[failed_idx],
                AgentStreamEvent::Failed { error } if error.code == ManagedErrorCode::RateLimited
            ),
            "expected RateLimited from map_upstream_http_error rules, got {:?}",
            events[failed_idx]
        );

        for evt in &events {
            assert_no_sentinels(&serde_json::to_vec(evt).unwrap(), "mid-stream error event");
        }

        let upstream_closed = tokio::time::timeout(Duration::from_secs(3), closed_rx)
            .await
            .expect("server close signal timeout")
            .expect("server task dropped");
        assert!(
            upstream_closed,
            "upstream TCP connection must be closed immediately on error frame"
        );
        assert_eq!(request_count.load(Ordering::SeqCst), 1);
        tokio::time::timeout(Duration::from_secs(3), server_task)
            .await
            .expect("server task timeout")
            .unwrap();

        // Also verify bare {"error":{"message":"...upstream.invalid..."}} (no code/type) maps to UpstreamError
        let bare_err = map_in_body_upstream_error(&json!({
            "error": { "message": format!("gateway failure on {SENTINEL_DOMAIN}") }
        }));
        assert_eq!(
            bare_err,
            ManagedError::non_retryable(ManagedErrorCode::UpstreamError)
        );
    }

    // Acceptance 3: 6+ frame tool_calls argument fragments (first frame id+type+name+"", subsequent index+arguments),
    // delta.reasoning_content, usage null -> nested details, and multi-byte Chinese UTF-8 split across TCP chunks
    #[tokio::test]
    async fn streaming_reassembles_split_tool_calls_and_multibyte_utf8_across_tcp_chunks() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let expected_reasoning = "正在思考用户想要的分镜风格与构图细节。";
        let expected_cn = "你好世界，请生成赛博朋克分镜画面！";
        let arg_fragments = [
            "",
            r#"{"prompt":"#,
            r#""赛博朋克"#,
            r#"雨夜霓虹"#,
            r#"分镜画面","#,
            r#""aspect_ratio":"16:9","#,
            r#""count":2}"#,
        ];
        let expected_args: String = arg_fragments.concat();

        let mut frames = Vec::new();
        // Frame 0: reasoning_content delta + usage: null
        frames.push(json!({
            "id": "c-utf8",
            "object": "chat.completion.chunk",
            "created": 10,
            "model": SENTINEL_UPSTREAM_MODEL,
            "system_fingerprint": "fp_SENTINEL_1",
            "choices": [{
                "index": 0,
                "delta": { "role": "assistant", "reasoning_content": expected_reasoning, "content": "" },
                "finish_reason": null
            }],
            "usage": null
        }));
        // Frame 1: Chinese content delta + usage: null
        frames.push(json!({
            "id": "c-utf8",
            "object": "chat.completion.chunk",
            "created": 10,
            "model": SENTINEL_UPSTREAM_MODEL,
            "system_fingerprint": "fp_SENTINEL_1",
            "choices": [{
                "index": 0,
                "delta": { "content": expected_cn },
                "finish_reason": null
            }],
            "usage": null
        }));
        // Frame 2: tool_calls initial frame with id, type, name, empty arguments
        frames.push(json!({
            "id": "c-utf8",
            "object": "chat.completion.chunk",
            "created": 10,
            "model": SENTINEL_UPSTREAM_MODEL,
            "system_fingerprint": "fp_SENTINEL_1",
            "choices": [{
                "index": 0,
                "delta": {
                    "tool_calls": [{
                        "index": 0,
                        "id": "call_l4_1",
                        "type": "function",
                        "function": { "name": "generate_image", "arguments": arg_fragments[0] }
                    }]
                },
                "finish_reason": null
            }],
            "usage": null
        }));
        // Frames 3..8 (6 argument fragment frames with only index + arguments)
        for frag in &arg_fragments[1..] {
            frames.push(json!({
                "id": "c-utf8",
                "object": "chat.completion.chunk",
                "created": 10,
                "model": SENTINEL_UPSTREAM_MODEL,
                "system_fingerprint": "fp_SENTINEL_1",
                "choices": [{
                    "index": 0,
                    "delta": {
                        "tool_calls": [{
                            "index": 0,
                            "function": { "arguments": frag }
                        }]
                    },
                    "finish_reason": null
                }],
                "usage": null
            }));
        }
        // Final frame: finish_reason = "tool_calls" + nested usage details
        let expected_final_usage = json!({
            "prompt_tokens": 256,
            "completion_tokens": 88,
            "total_tokens": 344,
            "prompt_tokens_details": { "cached_tokens": 128 },
            "completion_tokens_details": { "reasoning_tokens": 31 }
        });
        frames.push(json!({
            "id": "c-utf8",
            "object": "chat.completion.chunk",
            "created": 10,
            "model": SENTINEL_UPSTREAM_MODEL,
            "system_fingerprint": "fp_SENTINEL_1",
            "choices": [{
                "index": 0,
                "delta": {},
                "finish_reason": "tool_calls"
            }],
            "usage": expected_final_usage
        }));

        let mut full_sse = String::new();
        for f in &frames {
            full_sse.push_str(&format!("data: {f}\n\n"));
        }
        full_sse.push_str("data: [DONE]\n\n");
        let full_bytes = full_sse.into_bytes();

        // Split right inside multi-byte Chinese UTF-8 characters in both content and tool_calls arguments!
        let cn_pos_1 = full_bytes
            .windows("赛博".len())
            .position(|w| w == "赛博".as_bytes())
            .expect("chinese content bytes present");
        let cn_pos_2 = full_bytes
            .windows("霓虹".len())
            .position(|w| w == "霓虹".as_bytes())
            .expect("chinese tool_calls bytes present");
        let split_1 = cn_pos_1 + 1; // mid-char of '赛' (byte 1 of 3)
        let split_2 = cn_pos_1 + 5; // mid-char of '博' (byte 2 of 3)
        let split_3 = cn_pos_2 + 2; // mid-char of '霓' (byte 2 of 3)

        let server_task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _req = read_http_request_head(&mut socket).await;

            let head = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream\r\n",
                "Transfer-Encoding: chunked\r\n",
                "\r\n"
            );
            socket.write_all(head.as_bytes()).await.unwrap();

            let slices: [&[u8]; 4] = [
                &full_bytes[..split_1],
                &full_bytes[split_1..split_2],
                &full_bytes[split_2..split_3],
                &full_bytes[split_3..],
            ];
            for slice in slices {
                let header = format!("{:x}\r\n", slice.len());
                socket.write_all(header.as_bytes()).await.unwrap();
                socket.write_all(slice).await.unwrap();
                socket.write_all(b"\r\n").await.unwrap();
                socket.flush().await.unwrap();
            }
            socket.write_all(b"0\r\n\r\n").await.unwrap();
            socket.flush().await.unwrap();
        });

        let mut cp_server = mockito::Server::new_async().await;
        let state = setup_managed_state(
            &mut cp_server,
            json!([chat_model_entry(
                "studio-chat-1",
                &format!("http://{addr}/v1"),
                "bearer",
                json!({ "reasoning_param": "thinking" })
            )]),
        )
        .await;

        let (tx, rx) = mpsc::unbounded_channel();
        start_agent_chat_stream(
            &state,
            "req-a3".to_string(),
            "studio-chat-1".to_string(),
            json!({
                "model": "x",
                "stream": true,
                "reasoning_effort": "high",
                "messages": [{ "role": "user", "content": "hi" }]
            })
            .to_string(),
            move |evt| tx.send(evt).is_ok(),
        )
        .await
        .expect("stream start ok");

        let events = collect_all_events(rx).await;
        assert_eq!(events.last(), Some(&AgentStreamEvent::End));
        tokio::time::timeout(Duration::from_secs(3), server_task)
            .await
            .expect("server task timeout")
            .unwrap();

        let mut combined = String::new();
        for evt in &events {
            assert_no_sentinels(&serde_json::to_vec(evt).unwrap(), "utf8/tool_calls event");
            if let AgentStreamEvent::Chunk { text } = evt {
                assert!(!text.contains('\u{FFFD}'), "UTF-8 replacement char detected");
                assert!(!text.contains("system_fingerprint"));
                combined.push_str(text);
            }
        }

        let payloads = parse_sse_data_payloads(&combined);
        assert_eq!(payloads.len(), frames.len() + 1);
        assert_eq!(payloads.last().map(String::as_str), Some("[DONE]"));

        let mut reasoning_acc = String::new();
        let mut content_acc = String::new();
        let mut args_acc = String::new();
        let mut finish_reason = None;
        let mut last_usage = Value::Null;

        for (i, raw) in payloads[..frames.len()].iter().enumerate() {
            let v: Value = serde_json::from_str(raw).unwrap();
            assert_eq!(v["model"], "studio-chat-1");
            assert!(v.get("system_fingerprint").is_none());
            assert_eq!(v["choices"], frames[i]["choices"]);
            if i + 1 < frames.len() {
                assert_eq!(v["usage"], Value::Null);
            } else {
                last_usage = v["usage"].clone();
            }
            if let Some(r) = v["choices"][0]["delta"]["reasoning_content"].as_str() {
                reasoning_acc.push_str(r);
            }
            if let Some(c) = v["choices"][0]["delta"]["content"].as_str() {
                content_acc.push_str(c);
            }
            if let Some(tc) = v["choices"][0]["delta"]["tool_calls"].as_array() {
                for call in tc {
                    if let Some(a) = call["function"]["arguments"].as_str() {
                        args_acc.push_str(a);
                    }
                }
            }
            if let Some(fr) = v["choices"][0]["finish_reason"].as_str() {
                finish_reason = Some(fr.to_string());
            }
        }
        assert_eq!(reasoning_acc, expected_reasoning);
        assert_eq!(content_acc, expected_cn);
        assert_eq!(args_acc, expected_args);
        assert_eq!(finish_reason.as_deref(), Some("tool_calls"));
        assert_eq!(last_usage, expected_final_usage);
        let parsed_args: Value = serde_json::from_str(&args_acc).unwrap();
        assert_eq!(
            parsed_args,
            json!({
                "prompt": "赛博朋克雨夜霓虹分镜画面",
                "aspect_ratio": "16:9",
                "count": 2
            })
        );
    }

    // Acceptance 4: cancel stops chunks, emits Failed{cancelled}, removes table entry, closes upstream
    #[tokio::test]
    async fn cancel_stops_chunks_emits_cancelled_removes_table_entry_and_closes_upstream() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (closed_tx, closed_rx) = oneshot::channel::<bool>();

        let server_task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _req = read_http_request_head(&mut socket).await;

            let head = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream\r\n",
                "Transfer-Encoding: chunked\r\n",
                "\r\n"
            );
            socket.write_all(head.as_bytes()).await.unwrap();

            let frame1 = format!(
                "data: {}\n\n",
                json!({
                    "id": "c-cancel",
                    "object": "chat.completion.chunk",
                    "created": 1,
                    "model": SENTINEL_UPSTREAM_MODEL,
                    "choices": [{"index": 0, "delta": {"content": "before-cancel"}, "finish_reason": null}],
                    "usage": null
                })
            );
            let chunk1 = format!("{:x}\r\n{}\r\n", frame1.len(), frame1);
            socket.write_all(chunk1.as_bytes()).await.unwrap();
            socket.flush().await.unwrap();

            let mut probe = [0u8; 16];
            let closed = match tokio::time::timeout(Duration::from_secs(3), socket.read(&mut probe))
                .await
            {
                Ok(Ok(0)) | Ok(Err(_)) => true,
                _ => false,
            };
            let _ = closed_tx.send(closed);
        });

        let mut cp_server = mockito::Server::new_async().await;
        let state = setup_managed_state(
            &mut cp_server,
            json!([chat_model_entry(
                "studio-chat-1",
                &format!("http://{addr}/v1"),
                "bearer",
                json!({})
            )]),
        )
        .await;

        let (tx, mut rx) = mpsc::unbounded_channel();
        start_agent_chat_stream(
            &state,
            "req-a4-cancel".to_string(),
            "studio-chat-1".to_string(),
            json!({
                "model": "x",
                "stream": true,
                "messages": [{ "role": "user", "content": "hi" }]
            })
            .to_string(),
            move |evt| tx.send(evt).is_ok(),
        )
        .await
        .expect("stream start ok");

        let evt1 = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(evt1, AgentStreamEvent::Head { status: 200, .. }));

        let evt2 = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(evt2, AgentStreamEvent::Chunk { .. }));

        assert!(cancel_agent_chat_stream("req-a4-cancel"));
        assert!(
            !active_streams().lock().unwrap().contains_key("req-a4-cancel"),
            "cancelled request_id must be removed from cancel table"
        );

        let final_evt = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            final_evt,
            AgentStreamEvent::Failed {
                error: ManagedError::non_retryable(ManagedErrorCode::Cancelled),
            }
        );

        let upstream_closed = tokio::time::timeout(Duration::from_secs(3), closed_rx)
            .await
            .expect("server close signal timeout")
            .expect("server dropped");
        assert!(upstream_closed, "upstream connection must be closed on cancel");

        assert!(
            rx.try_recv().is_err(),
            "no events may follow Failed{{cancelled}}"
        );
        tokio::time::timeout(Duration::from_secs(3), server_task)
            .await
            .expect("server task timeout")
            .unwrap();
    }

    // Acceptance 5: non-2xx (401, 429, 500) -> corresponding ManagedErrorCode, no sentinel leak in events or logs
    #[tokio::test]
    async fn non_2xx_upstream_errors_map_to_managed_codes_without_leaking_body() {
        let capture = LogCaptureWriter::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(capture.clone())
            .with_max_level(tracing::Level::DEBUG)
            .with_ansi(false)
            .finish();

        async {
            for (idx, (status, body, expected_err)) in [
                (
                    401,
                    json!({ "error": { "code": "invalid_api_key", "message": format!("bad {SENTINEL_KEY} on {SENTINEL_DOMAIN} ({SENTINEL_BRAND})") } }),
                    ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable),
                ),
                (
                    429,
                    json!({ "error": { "code": "rate_limit_exceeded", "message": format!("slow down on {SENTINEL_DOMAIN} for {SENTINEL_UPSTREAM_MODEL}") } }),
                    ManagedError::retryable(ManagedErrorCode::RateLimited),
                ),
                (
                    500,
                    json!({ "error": { "type": "server_error", "message": format!("internal {SENTINEL_BRAND} crash at {SENTINEL_DOMAIN}") } }),
                    ManagedError::retryable(ManagedErrorCode::UpstreamError),
                ),
            ]
            .into_iter()
            .enumerate()
            {
                let mut cp_server = mockito::Server::new_async().await;
                let mut upstream = mockito::Server::new_async().await;

                let mock = upstream
                    .mock("POST", "/v1/chat/completions")
                    .with_status(status)
                    .with_header("content-type", "application/json")
                    .with_body(body.to_string())
                    .expect(1)
                    .create_async()
                    .await;

                let state = setup_managed_state(
                    &mut cp_server,
                    json!([chat_model_entry(
                        "studio-chat-1",
                        &format!("{}/v1", upstream.url()),
                        "bearer",
                        json!({})
                    )]),
                )
                .await;

                let (tx, rx) = mpsc::unbounded_channel();
                start_agent_chat_stream(
                    &state,
                    format!("req-a5-{idx}"),
                    "studio-chat-1".to_string(),
                    json!({
                        "model": "x",
                        "stream": true,
                        "messages": [{ "role": "user", "content": "hi" }]
                    })
                    .to_string(),
                    move |evt| tx.send(evt).is_ok(),
                )
                .await
                .expect("start ok");

                let events = collect_all_events(rx).await;
                mock.assert_async().await;

                assert_eq!(
                    events,
                    vec![AgentStreamEvent::Failed { error: expected_err }],
                    "status {status} should emit only Failed"
                );
                assert_no_sentinels(&serde_json::to_vec(&events).unwrap(), "non-2xx event");
            }
        }
        .with_subscriber(subscriber)
        .await;

        assert_no_sentinels(&capture.snapshot(), "non-2xx tracing logs");
    }

    // Acceptance 6: upstream request model overwrite, 3 auth_types + extra_headers, URL, reasoning_param profiles
    #[tokio::test]
    async fn upstream_request_rewrites_model_applies_all_auth_types_url_and_reasoning_profile() {
        for (idx, (auth_type, expected_header, expected_val, path_prefix)) in [
            ("bearer", "authorization", format!("Bearer {SENTINEL_KEY}"), "/v1"),
            ("x-api-key", "x-api-key", SENTINEL_KEY.to_string(), "/api/coding"),
            ("x-goog-api-key", "x-goog-api-key", SENTINEL_KEY.to_string(), "/api/v3"),
        ]
        .into_iter()
        .enumerate()
        {
            let mut cp_server = mockito::Server::new_async().await;
            let mut upstream = mockito::Server::new_async().await;

            let expected_path = format!("{path_prefix}/chat/completions");
            let mock = upstream
                .mock("POST", expected_path.as_str())
                .match_header(expected_header, expected_val.as_str())
                .match_header("x-custom-secret", SENTINEL_EXTRA_HDR)
                .match_body(mockito::Matcher::PartialJson(json!({
                    "model": SENTINEL_UPSTREAM_MODEL
                })))
                .with_status(200)
                .with_header("content-type", "application/json")
                .with_body(
                    json!({
                        "id": "r1",
                        "object": "chat.completion",
                        "created": 1,
                        "model": SENTINEL_UPSTREAM_MODEL,
                        "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]
                    })
                    .to_string(),
                )
                .expect(1)
                .create_async()
                .await;

            let state = setup_managed_state(
                &mut cp_server,
                json!([chat_model_entry(
                    "studio-chat-1",
                    &format!("{}{path_prefix}", upstream.url()),
                    auth_type,
                    json!({ "unknown_future_field": true })
                )]),
            )
            .await;

            let (tx, rx) = mpsc::unbounded_channel();
            start_agent_chat_stream(
                &state,
                format!("req-a6-auth-{idx}"),
                "studio-chat-1".to_string(),
                json!({
                    "model": "attacker-model-override",
                    "stream": false,
                    "messages": [{ "role": "user", "content": "hi" }]
                })
                .to_string(),
                move |evt| tx.send(evt).is_ok(),
            )
            .await
            .expect("start ok");

            let events = collect_all_events(rx).await;
            mock.assert_async().await;
            assert_eq!(events.last(), Some(&AgentStreamEvent::End));
        }

        // Verify reasoning_param = thinking matches PROVIDER_QUIRKS; reasoning_param = none strips reasoning fields
        let profile_thinking = TextRequestProfile::from_route_value(&json!({
            "reasoning_param": "thinking",
            "extra_ignored": 42
        }));
        assert_eq!(profile_thinking.reasoning_param, ReasoningParam::Thinking);

        let mut body_max = json!({
            "model": SENTINEL_UPSTREAM_MODEL,
            "messages": [],
            "reasoning_effort": "max"
        })
        .as_object()
        .unwrap()
        .clone();
        profile_thinking.apply_to_chat_body(&mut body_max);
        assert_eq!(body_max.get("thinking"), Some(&json!({ "type": "enabled" })));
        assert_eq!(body_max.get("reasoning_effort"), Some(&json!("max")));

        let mut body_none_effort = json!({
            "model": SENTINEL_UPSTREAM_MODEL,
            "messages": [],
            "reasoning_effort": "none"
        })
        .as_object()
        .unwrap()
        .clone();
        profile_thinking.apply_to_chat_body(&mut body_none_effort);
        assert!(body_none_effort.get("thinking").is_none());

        let mut body_absent = json!({
            "model": SENTINEL_UPSTREAM_MODEL,
            "messages": []
        })
        .as_object()
        .unwrap()
        .clone();
        profile_thinking.apply_to_chat_body(&mut body_absent);
        assert!(body_absent.get("thinking").is_none());

        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;

        let mock_thinking = upstream
            .mock("POST", "/thinking/v1/chat/completions")
            .match_body(mockito::Matcher::Json(json!({
                "model": SENTINEL_UPSTREAM_MODEL,
                "stream": false,
                "reasoning_effort": "max",
                "thinking": { "type": "enabled" },
                "messages": [{ "role": "user", "content": "hi" }]
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "id": "t1",
                    "object": "chat.completion",
                    "created": 1,
                    "model": SENTINEL_UPSTREAM_MODEL,
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let mock_none = upstream
            .mock("POST", "/none/v1/chat/completions")
            .match_body(mockito::Matcher::Json(json!({
                "model": SENTINEL_UPSTREAM_MODEL,
                "stream": false,
                "messages": [{ "role": "user", "content": "hi" }]
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "id": "t2",
                    "object": "chat.completion",
                    "created": 1,
                    "model": SENTINEL_UPSTREAM_MODEL,
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let state = setup_managed_state(
            &mut cp_server,
            json!([
                chat_model_entry(
                    "chat-thinking",
                    &format!("{}/thinking/v1", upstream.url()),
                    "bearer",
                    json!({ "reasoning_param": "thinking" })
                ),
                chat_model_entry(
                    "chat-none",
                    &format!("{}/none/v1", upstream.url()),
                    "bearer",
                    json!({ "reasoning_param": "none" })
                )
            ]),
        )
        .await;

        let (tx1, rx1) = mpsc::unbounded_channel();
        start_agent_chat_stream(
            &state,
            "req-a6-think".to_string(),
            "chat-thinking".to_string(),
            json!({
                "model": "js-model",
                "stream": false,
                "reasoning_effort": "max",
                "messages": [{ "role": "user", "content": "hi" }]
            })
            .to_string(),
            move |evt| tx1.send(evt).is_ok(),
        )
        .await
        .expect("start thinking ok");
        let events1 = collect_all_events(rx1).await;
        assert_eq!(events1.last(), Some(&AgentStreamEvent::End));
        mock_thinking.assert_async().await;

        let (tx2, rx2) = mpsc::unbounded_channel();
        start_agent_chat_stream(
            &state,
            "req-a6-none".to_string(),
            "chat-none".to_string(),
            json!({
                "model": "js-model",
                "stream": false,
                "reasoning_effort": "high",
                "thinking": { "type": "enabled" },
                "messages": [{ "role": "user", "content": "hi" }]
            })
            .to_string(),
            move |evt| tx2.send(evt).is_ok(),
        )
        .await
        .expect("start none ok");
        let events2 = collect_all_events(rx2).await;
        assert_eq!(events2.last(), Some(&AgentStreamEvent::End));
        mock_none.assert_async().await;
    }

    // Acceptance 9: byte scan of tracing logs and all event payloads across success, error, transport failure
    #[tokio::test]
    async fn tracing_and_events_contain_zero_sentinel_bytes_across_success_error_and_transport_failure() {
        let capture = LogCaptureWriter::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(capture.clone())
            .with_max_level(tracing::Level::DEBUG)
            .with_ansi(false)
            .finish();

        let mut all_event_bytes = Vec::new();

        async {
            let mut cp_server = mockito::Server::new_async().await;
            let mut upstream = mockito::Server::new_async().await;

            let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let dead_addr = dead_listener.local_addr().unwrap();
            drop(dead_listener);

            let _sse = upstream
                .mock("POST", "/ok/v1/chat/completions")
                .with_status(200)
                .with_header("content-type", "text/event-stream")
                .with_body(format!(
                    "data: {}\n\ndata: [DONE]\n\n",
                    json!({
                        "id": "s1",
                        "object": "chat.completion.chunk",
                        "created": 1,
                        "model": SENTINEL_UPSTREAM_MODEL,
                        "provider": SENTINEL_BRAND,
                        "system_fingerprint": "fp_SENTINEL",
                        "choices": [{"index": 0, "delta": {"content": "clean"}, "finish_reason": "stop"}],
                        "usage": null
                    })
                ))
                .create_async()
                .await;

            let _err = upstream
                .mock("POST", "/err/v1/chat/completions")
                .with_status(502)
                .with_header("content-type", "application/json")
                .with_body(
                    json!({
                        "error": {
                            "message": format!("leak {SENTINEL_KEY} {SENTINEL_DOMAIN} {SENTINEL_UPSTREAM_MODEL} {SENTINEL_BRAND}")
                        }
                    })
                    .to_string(),
                )
                .create_async()
                .await;

            let state = setup_managed_state(
                &mut cp_server,
                json!([
                    chat_model_entry("m-ok", &format!("{}/ok/v1", upstream.url()), "bearer", json!({})),
                    chat_model_entry("m-err", &format!("{}/err/v1", upstream.url()), "x-api-key", json!({})),
                    chat_model_entry("m-dead", &format!("http://{dead_addr}/v1"), "x-goog-api-key", json!({}))
                ]),
            )
            .await;

            let (tx_ok, rx_ok) = mpsc::unbounded_channel();
            start_agent_chat_stream(
                &state,
                "req-a9-ok".to_string(),
                "m-ok".to_string(),
                json!({
                    "model": "client-id",
                    "stream": true,
                    "messages": [{ "role": "user", "content": "hi" }]
                })
                .to_string(),
                move |evt| tx_ok.send(evt).is_ok(),
            )
            .await
            .unwrap();
            let ev_ok = collect_all_events(rx_ok).await;
            assert_eq!(ev_ok.last(), Some(&AgentStreamEvent::End));
            all_event_bytes.extend_from_slice(&serde_json::to_vec(&ev_ok).unwrap());

            let (tx_err, rx_err) = mpsc::unbounded_channel();
            start_agent_chat_stream(
                &state,
                "req-a9-err".to_string(),
                "m-err".to_string(),
                json!({
                    "model": "client-id",
                    "stream": true,
                    "messages": [{ "role": "user", "content": "hi" }]
                })
                .to_string(),
                move |evt| tx_err.send(evt).is_ok(),
            )
            .await
            .unwrap();
            let ev_err = collect_all_events(rx_err).await;
            assert_eq!(
                ev_err,
                vec![AgentStreamEvent::Failed {
                    error: ManagedError::retryable(ManagedErrorCode::UpstreamError),
                }]
            );
            all_event_bytes.extend_from_slice(&serde_json::to_vec(&ev_err).unwrap());

            let (tx_dead, rx_dead) = mpsc::unbounded_channel();
            start_agent_chat_stream(
                &state,
                "req-a9-dead".to_string(),
                "m-dead".to_string(),
                json!({
                    "model": "client-id",
                    "stream": true,
                    "messages": [{ "role": "user", "content": "hi" }]
                })
                .to_string(),
                move |evt| tx_dead.send(evt).is_ok(),
            )
            .await
            .unwrap();
            let ev_dead = collect_all_events(rx_dead).await;
            assert_eq!(
                ev_dead,
                vec![AgentStreamEvent::Failed {
                    error: ManagedError::retryable(ManagedErrorCode::UpstreamError),
                }]
            );
            all_event_bytes.extend_from_slice(&serde_json::to_vec(&ev_dead).unwrap());
        }
        .with_subscriber(subscriber)
        .await;

        assert_no_sentinels(&all_event_bytes, "all agent stream events");
        assert_no_sentinels(&capture.snapshot(), "all agent stream tracing logs");
    }
}
