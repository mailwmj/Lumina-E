use std::collections::{BTreeMap, HashMap};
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
use url::{Host, Url};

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

const ALLOWED_OUTBOUND_FIELDS: [&str; 14] = [
    "messages",
    "tools",
    "tool_choice",
    "stream",
    "temperature",
    "top_p",
    "max_tokens",
    "max_completion_tokens",
    "stop",
    "response_format",
    "seed",
    "n",
    "presence_penalty",
    "frequency_penalty",
];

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
        // Non-standard top-level `reasoning` is stripped in all profile modes.
        body.remove("reasoning");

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
            }
        }
    }
}

/// Redacts route-level sensitive values (`api_key` and `base_url` host, case-insensitive)
/// to `***` across single-shot and cross-frame streaming text.
#[derive(Debug, Clone, Default)]
pub struct RouteRedactor {
    /// Non-empty ASCII-lowercased needles, deduplicated and sorted longest-first.
    needles: Vec<String>,
}

impl RouteRedactor {
    pub fn from_route(route: &Route) -> Self {
        let mut needles = Vec::new();
        let api_key = route.api_key.expose();
        if !api_key.is_empty() {
            needles.push(api_key.to_ascii_lowercase());
        }
        match route.base_url.host() {
            Some(Host::Domain(domain)) => {
                let trimmed = domain.trim();
                if !trimmed.is_empty() {
                    needles.push(trimmed.to_ascii_lowercase());
                }
            }
            Some(Host::Ipv4(ip)) if !ip.is_loopback() => {
                needles.push(ip.to_string());
            }
            Some(Host::Ipv6(ip)) if !ip.is_loopback() => {
                needles.push(ip.to_string());
                needles.push(format!("[{ip}]"));
            }
            _ => {}
        }
        needles.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        needles.dedup();
        Self { needles }
    }

    pub fn is_empty(&self) -> bool {
        self.needles.is_empty()
    }

    fn redact_with_last_mark(&self, input: &str) -> (String, usize) {
        if self.needles.is_empty() || input.is_empty() {
            return (input.to_string(), 0);
        }

        let lower = input.to_ascii_lowercase();
        let bytes = lower.as_bytes();
        let mut out = String::with_capacity(input.len());
        let mut i = 0usize;
        let mut last_replacement_end = 0usize;

        while i < bytes.len() {
            let mut matched_len = 0usize;
            for needle in &self.needles {
                if bytes[i..].starts_with(needle.as_bytes()) {
                    matched_len = needle.len();
                    break;
                }
            }
            if matched_len > 0 {
                out.push_str("***");
                last_replacement_end = out.len();
                i += matched_len;
            } else {
                let ch = input[i..].chars().next().unwrap();
                out.push(ch);
                i += ch.len_utf8();
            }
        }

        (out, last_replacement_end)
    }

    pub fn redact_complete(&self, input: &str) -> String {
        self.redact_with_last_mark(input).0
    }

    fn longest_prefix_overlap(&self, tail: &str) -> usize {
        if tail.is_empty() || self.needles.is_empty() {
            return 0;
        }
        let lower = tail.to_ascii_lowercase();
        let bytes = lower.as_bytes();
        let max_len = self
            .needles
            .iter()
            .map(|n| n.len().saturating_sub(1))
            .max()
            .unwrap_or(0)
            .min(bytes.len());

        for len in (1..=max_len).rev() {
            let start = bytes.len() - len;
            if !tail.is_char_boundary(start) {
                continue;
            }
            let suffix = &bytes[start..];
            if self
                .needles
                .iter()
                .any(|needle| needle.len() > len && needle.as_bytes().starts_with(suffix))
            {
                return len;
            }
        }
        0
    }

    pub fn redact_json_strings(&self, value: &mut Value) {
        if self.needles.is_empty() {
            return;
        }
        match value {
            Value::String(s) => {
                *s = self.redact_complete(s);
            }
            Value::Array(items) => {
                for item in items {
                    self.redact_json_strings(item);
                }
            }
            Value::Object(map) => {
                for val in map.values_mut() {
                    self.redact_json_strings(val);
                }
            }
            _ => {}
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum StreamDeltaField {
    Content,
    ReasoningContent,
    ToolCallArguments,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct StreamFieldKey {
    choice_index: u64,
    field: StreamDeltaField,
    tool_call_index: Option<u64>,
}

struct StreamingChoiceRedactor {
    redactor: RouteRedactor,
    buffers: BTreeMap<StreamFieldKey, String>,
}

impl StreamingChoiceRedactor {
    fn new(redactor: RouteRedactor) -> Self {
        Self {
            redactor,
            buffers: BTreeMap::new(),
        }
    }

    fn push_field(&mut self, key: StreamFieldKey, fragment: &str) -> String {
        if self.redactor.is_empty() {
            return fragment.to_string();
        }
        let mut combined = self.buffers.remove(&key).unwrap_or_default();
        combined.push_str(fragment);
        let (replaced, last_mark_end) = self.redactor.redact_with_last_mark(&combined);
        let holdback = self
            .redactor
            .longest_prefix_overlap(&replaced[last_mark_end..]);
        let split = replaced.len() - holdback;
        if holdback > 0 {
            self.buffers.insert(key, replaced[split..].to_string());
        }
        replaced[..split].to_string()
    }

    fn redact_sse_choices(&mut self, sanitized: &mut Value) {
        if self.redactor.is_empty() {
            return;
        }
        let Some(choices) = sanitized.get_mut("choices").and_then(Value::as_array_mut) else {
            return;
        };

        for (pos, choice) in choices.iter_mut().enumerate() {
            let Some(choice_obj) = choice.as_object_mut() else {
                continue;
            };
            let choice_index = choice_obj
                .get("index")
                .and_then(Value::as_u64)
                .unwrap_or(pos as u64);
            let is_finished = choice_obj
                .get("finish_reason")
                .is_some_and(|v| !v.is_null());

            if let Some(delta_obj) = choice_obj.get_mut("delta").and_then(Value::as_object_mut) {
                if let Some(Value::String(s)) = delta_obj.get_mut("content") {
                    let key = StreamFieldKey {
                        choice_index,
                        field: StreamDeltaField::Content,
                        tool_call_index: None,
                    };
                    *s = self.push_field(key, s);
                }
                if let Some(Value::String(s)) = delta_obj.get_mut("reasoning_content") {
                    let key = StreamFieldKey {
                        choice_index,
                        field: StreamDeltaField::ReasoningContent,
                        tool_call_index: None,
                    };
                    *s = self.push_field(key, s);
                }
                if let Some(Value::Array(tool_calls)) = delta_obj.get_mut("tool_calls") {
                    for (tc_pos, tc) in tool_calls.iter_mut().enumerate() {
                        let Some(tc_obj) = tc.as_object_mut() else {
                            continue;
                        };
                        let tc_index = tc_obj
                            .get("index")
                            .and_then(Value::as_u64)
                            .unwrap_or(tc_pos as u64);
                        if let Some(func_obj) =
                            tc_obj.get_mut("function").and_then(Value::as_object_mut)
                        {
                            if let Some(Value::String(args)) = func_obj.get_mut("arguments") {
                                let key = StreamFieldKey {
                                    choice_index,
                                    field: StreamDeltaField::ToolCallArguments,
                                    tool_call_index: Some(tc_index),
                                };
                                *args = self.push_field(key, args);
                            }
                        }
                    }
                }
            }

            if is_finished {
                self.flush_choice_into(choice_index, choice_obj);
            }
        }
    }

    fn flush_choice_into(&mut self, choice_index: u64, choice_obj: &mut Map<String, Value>) {
        let keys: Vec<StreamFieldKey> = self
            .buffers
            .keys()
            .copied()
            .filter(|k| k.choice_index == choice_index)
            .collect();
        if keys.is_empty() {
            return;
        }
        let delta_val = choice_obj
            .entry("delta".to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        let Some(delta_obj) = delta_val.as_object_mut() else {
            return;
        };

        for key in keys {
            let Some(tail) = self.buffers.remove(&key) else {
                continue;
            };
            if tail.is_empty() {
                continue;
            }
            let clean_tail = self.redactor.redact_complete(&tail);
            append_flushed_tail_to_delta(delta_obj, key, &clean_tail);
        }
    }

    fn flush_remaining_as_frame(&mut self, public_model_id: &str) -> Option<Value> {
        if self.buffers.is_empty() {
            return None;
        }
        let remaining = std::mem::take(&mut self.buffers);
        let mut by_choice: BTreeMap<u64, Map<String, Value>> = BTreeMap::new();
        for (key, tail) in remaining {
            if tail.is_empty() {
                continue;
            }
            let clean_tail = self.redactor.redact_complete(&tail);
            let delta_obj = by_choice.entry(key.choice_index).or_default();
            append_flushed_tail_to_delta(delta_obj, key, &clean_tail);
        }
        if by_choice.is_empty() {
            return None;
        }

        let choices: Vec<Value> = by_choice
            .into_iter()
            .map(|(choice_index, delta_obj)| {
                json!({
                    "index": choice_index,
                    "delta": Value::Object(delta_obj),
                    "finish_reason": Value::Null
                })
            })
            .collect();
        Some(json!({
            "object": "chat.completion.chunk",
            "model": public_model_id,
            "choices": choices
        }))
    }

    fn clear(&mut self) {
        self.buffers.clear();
    }
}

fn append_flushed_tail_to_delta(
    delta_obj: &mut Map<String, Value>,
    key: StreamFieldKey,
    tail: &str,
) {
    match key.field {
        StreamDeltaField::Content => match delta_obj.get_mut("content") {
            Some(Value::String(existing)) => existing.push_str(tail),
            _ => {
                delta_obj.insert("content".to_string(), Value::String(tail.to_string()));
            }
        },
        StreamDeltaField::ReasoningContent => match delta_obj.get_mut("reasoning_content") {
            Some(Value::String(existing)) => existing.push_str(tail),
            _ => {
                delta_obj.insert(
                    "reasoning_content".to_string(),
                    Value::String(tail.to_string()),
                );
            }
        },
        StreamDeltaField::ToolCallArguments => {
            let tc_index = key.tool_call_index.unwrap_or(0);
            let calls_val = delta_obj
                .entry("tool_calls".to_string())
                .or_insert_with(|| Value::Array(Vec::new()));
            if let Some(calls) = calls_val.as_array_mut() {
                if let Some(existing_tc) = calls.iter_mut().find(|tc| {
                    tc.get("index")
                        .and_then(Value::as_u64)
                        .is_some_and(|idx| idx == tc_index)
                }) {
                    if let Some(func_obj) = existing_tc
                        .as_object_mut()
                        .and_then(|o| o.get_mut("function"))
                        .and_then(Value::as_object_mut)
                    {
                        match func_obj.get_mut("arguments") {
                            Some(Value::String(existing)) => existing.push_str(tail),
                            _ => {
                                func_obj.insert(
                                    "arguments".to_string(),
                                    Value::String(tail.to_string()),
                                );
                            }
                        }
                        return;
                    }
                }
                calls.push(json!({
                    "index": tc_index,
                    "function": { "arguments": tail }
                }));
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

fn is_json_content_type(content_type: Option<&str>) -> bool {
    content_type
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .is_some_and(|mime| {
            let lower = mime.to_ascii_lowercase();
            lower == "application/json" || lower.ends_with("+json")
        })
}

struct SseStepOutcome {
    output_batch: String,
    done: bool,
    error: Option<ManagedError>,
}

struct SseProcessor {
    public_model_id: String,
    raw_buf: Vec<u8>,
    event_data_lines: Vec<String>,
    event_data_bytes: usize,
    event_is_error: bool,
    choice_redactor: StreamingChoiceRedactor,
}

impl SseProcessor {
    fn new(public_model_id: String, redactor: RouteRedactor) -> Self {
        Self {
            public_model_id,
            raw_buf: Vec::new(),
            event_data_lines: Vec::new(),
            event_data_bytes: 0,
            event_is_error: false,
            choice_redactor: StreamingChoiceRedactor::new(redactor),
        }
    }

    fn push_bytes(&mut self, bytes: &[u8]) -> SseStepOutcome {
        let mut outcome = SseStepOutcome {
            output_batch: String::new(),
            done: false,
            error: None,
        };

        if self.raw_buf.len().saturating_add(bytes.len()) > MAX_SSE_LINE_BUFFER_BYTES {
            self.choice_redactor.clear();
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
                self.choice_redactor.clear();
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
                    self.choice_redactor.clear();
                    outcome.error =
                        Some(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
                    return outcome;
                }
            }
        }

        if !self.event_data_lines.is_empty() || self.event_is_error {
            self.dispatch_event(&mut outcome);
            if outcome.done || outcome.error.is_some() {
                return outcome;
            }
        }

        self.emit_remaining_redactor_tails(&mut outcome);
        outcome
    }

    fn process_line(&mut self, line: &str, outcome: &mut SseStepOutcome) {
        if line.is_empty() {
            self.dispatch_event(outcome);
            return;
        }

        if line.starts_with(':') {
            return;
        }

        if let Some(event_name) = line.strip_prefix("event:") {
            self.event_is_error = event_name.trim().eq_ignore_ascii_case("error");
            return;
        }

        if let Some(raw_data) = line.strip_prefix("data:") {
            let value = raw_data.strip_prefix(' ').unwrap_or(raw_data);
            if self.event_data_bytes.saturating_add(value.len()) > MAX_SSE_PENDING_DATA_BYTES {
                self.choice_redactor.clear();
                self.event_data_lines.clear();
                self.event_data_bytes = 0;
                self.event_is_error = false;
                outcome.error = Some(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
                return;
            }
            self.event_data_bytes += value.len();
            self.event_data_lines.push(value.to_string());
        }
    }

    fn dispatch_event(&mut self, outcome: &mut SseStepOutcome) {
        let data_lines = std::mem::take(&mut self.event_data_lines);
        self.event_data_bytes = 0;
        let is_error = std::mem::replace(&mut self.event_is_error, false);

        let joined = data_lines.join("\n");
        let trimmed = joined.trim();
        if trimmed.is_empty() {
            if is_error {
                self.choice_redactor.clear();
                outcome.error = Some(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
            }
            return;
        }

        if trimmed == "[DONE]" {
            if is_error {
                self.choice_redactor.clear();
                outcome.error = Some(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
                return;
            }
            self.emit_remaining_redactor_tails(outcome);
            if outcome.error.is_some() {
                return;
            }
            outcome.output_batch.push_str("data: [DONE]\n\n");
            outcome.done = true;
            return;
        }

        let parsed = match serde_json::from_str::<Value>(trimmed) {
            Ok(value) => value,
            Err(_) => {
                self.choice_redactor.clear();
                outcome.error = Some(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
                return;
            }
        };

        if is_error {
            self.choice_redactor.clear();
            outcome.error = Some(map_in_body_upstream_error(&parsed));
            return;
        }

        match sanitize_chat_completion_value(parsed, &self.public_model_id) {
            Ok(mut sanitized) => {
                self.choice_redactor.redact_sse_choices(&mut sanitized);
                match serde_json::to_string(&sanitized) {
                    Ok(serialized) => {
                        outcome.output_batch.push_str("data: ");
                        outcome.output_batch.push_str(&serialized);
                        outcome.output_batch.push_str("\n\n");
                    }
                    Err(_) => {
                        self.choice_redactor.clear();
                        outcome.error =
                            Some(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
                    }
                }
            }
            Err(err) => {
                self.choice_redactor.clear();
                outcome.error = Some(err);
            }
        }
    }

    fn emit_remaining_redactor_tails(&mut self, outcome: &mut SseStepOutcome) {
        if let Some(flush_frame) = self
            .choice_redactor
            .flush_remaining_as_frame(&self.public_model_id)
        {
            match serde_json::to_string(&flush_frame) {
                Ok(serialized) => {
                    outcome.output_batch.push_str("data: ");
                    outcome.output_batch.push_str(&serialized);
                    outcome.output_batch.push_str("\n\n");
                }
                Err(_) => {
                    outcome.error =
                        Some(ManagedError::non_retryable(ManagedErrorCode::UpstreamError));
                }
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
    epoch_handle: Arc<AtomicU64>,
    start_epoch: u64,
}

impl StreamEmitter {
    fn new<F>(sink: F, epoch_handle: Arc<AtomicU64>, start_epoch: u64) -> Self
    where
        F: FnMut(AgentStreamEvent) -> bool + Send + 'static,
    {
        Self {
            inner: Mutex::new(EmitterInner {
                sink: Box::new(sink),
                closed: false,
            }),
            epoch_handle,
            start_epoch,
        }
    }

    fn epoch_changed(&self) -> bool {
        self.epoch_handle.load(Ordering::SeqCst) != self.start_epoch
    }

    fn emit_non_terminal(&self, event: AgentStreamEvent) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.closed {
            return false;
        }
        if self.epoch_changed() {
            guard.closed = true;
            let _ = (guard.sink)(AgentStreamEvent::Failed {
                error: ManagedError::non_retryable(ManagedErrorCode::AuthExpired),
            });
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
        let final_event = if matches!(event, AgentStreamEvent::End) && self.epoch_changed() {
            AgentStreamEvent::Failed {
                error: ManagedError::non_retryable(ManagedErrorCode::AuthExpired),
            }
        } else {
            event
        };
        let _ = (guard.sink)(final_event);
        true
    }

    fn emit_terminal_unconditional(&self, event: AgentStreamEvent) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.closed {
            return false;
        }
        guard.closed = true;
        let _ = (guard.sink)(event);
        true
    }
}

enum StreamState {
    Resolving {
        emitter: Arc<StreamEmitter>,
    },
    Running {
        abort_handle: AbortHandle,
        emitter: Arc<StreamEmitter>,
    },
}

struct ActiveStream {
    token: u64,
    state: StreamState,
}

static NEXT_STREAM_TOKEN: AtomicU64 = AtomicU64::new(1);
static ACTIVE_STREAMS: OnceLock<Mutex<HashMap<String, ActiveStream>>> = OnceLock::new();

fn active_streams() -> &'static Mutex<HashMap<String, ActiveStream>> {
    ACTIVE_STREAMS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct ActiveStreamGuard {
    request_id: String,
    token: u64,
    armed: bool,
}

impl ActiveStreamGuard {
    fn new(request_id: String, token: u64) -> Self {
        Self {
            request_id,
            token,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }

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
        if self.armed {
            self.remove_now();
        }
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

fn parse_request_body_object(body_json: &str) -> Result<Map<String, Value>, ManagedError> {
    let parsed: Value = serde_json::from_str(body_json)
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::InvalidInput))?;
    match parsed {
        Value::Object(obj) => Ok(obj),
        _ => Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput)),
    }
}

fn prepare_upstream_body(mut incoming: Map<String, Value>, route: &Route) -> Value {
    let mut outbound = Map::with_capacity(ALLOWED_OUTBOUND_FIELDS.len() + 3);
    outbound.insert(
        "model".to_string(),
        Value::String(route.upstream_model_id.clone()),
    );

    for key in ALLOWED_OUTBOUND_FIELDS {
        if let Some(value) = incoming.remove(key) {
            outbound.insert(key.to_string(), value);
        }
    }

    if let Some(Value::Object(mut opts)) = incoming.remove("stream_options") {
        if let Some(include_usage) = opts.remove("include_usage") {
            let mut filtered = Map::with_capacity(1);
            filtered.insert("include_usage".to_string(), include_usage);
            outbound.insert("stream_options".to_string(), Value::Object(filtered));
        }
    }

    if let Some(effort) = incoming.remove("reasoning_effort") {
        outbound.insert("reasoning_effort".to_string(), effort);
    }

    let profile = TextRequestProfile::from_route_value(&route.request_profile);
    profile.apply_to_chat_body(&mut outbound);
    Value::Object(outbound)
}

fn abort_on_epoch_change(request_id: &str, guard: &ActiveStreamGuard, emitter: &StreamEmitter) {
    warn!(
        request_id = request_id,
        stage = "session_epoch",
        code = ManagedErrorCode::AuthExpired.as_str(),
        "agent chat stream aborted due to session epoch change"
    );
    guard.remove_now();
    emitter.emit_terminal_unconditional(AgentStreamEvent::Failed {
        error: ManagedError::non_retryable(ManagedErrorCode::AuthExpired),
    });
}

#[allow(clippy::too_many_arguments)]
async fn run_stream_task(
    request_id: String,
    token: u64,
    public_model_id: String,
    endpoint: Url,
    headers: reqwest::header::HeaderMap,
    request_body: Value,
    redactor: RouteRedactor,
    epoch_handle: Arc<AtomicU64>,
    start_epoch: u64,
    emitter: Arc<StreamEmitter>,
) {
    let guard = ActiveStreamGuard::new(request_id.clone(), token);

    if epoch_handle.load(Ordering::SeqCst) != start_epoch {
        abort_on_epoch_change(&request_id, &guard, &emitter);
        return;
    }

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
            if epoch_handle.load(Ordering::SeqCst) != start_epoch {
                abort_on_epoch_change(&request_id, &guard, &emitter);
                return;
            }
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

    if epoch_handle.load(Ordering::SeqCst) != start_epoch {
        drop(response);
        abort_on_epoch_change(&request_id, &guard, &emitter);
        return;
    }

    let status = response.status();
    let status_u16 = status.as_u16();
    let raw_content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    if !status.is_success() {
        let raw_body = response.text().await.ok();
        if epoch_handle.load(Ordering::SeqCst) != start_epoch {
            abort_on_epoch_change(&request_id, &guard, &emitter);
            return;
        }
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
            drop(response);
            guard.remove_now();
            return;
        }

        let mut processor = SseProcessor::new(public_model_id, redactor);
        loop {
            match response.chunk().await {
                Ok(Some(bytes)) => {
                    if epoch_handle.load(Ordering::SeqCst) != start_epoch {
                        drop(response);
                        abort_on_epoch_change(&request_id, &guard, &emitter);
                        return;
                    }
                    let step = processor.push_bytes(&bytes);
                    if !step.output_batch.is_empty()
                        && !emitter.emit_non_terminal(AgentStreamEvent::Chunk {
                            text: step.output_batch,
                        })
                    {
                        drop(response);
                        guard.remove_now();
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
                    if epoch_handle.load(Ordering::SeqCst) != start_epoch {
                        abort_on_epoch_change(&request_id, &guard, &emitter);
                        return;
                    }
                    let tail = processor.finish();
                    if !tail.output_batch.is_empty()
                        && !emitter.emit_non_terminal(AgentStreamEvent::Chunk {
                            text: tail.output_batch,
                        })
                    {
                        guard.remove_now();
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
                    if epoch_handle.load(Ordering::SeqCst) != start_epoch {
                        drop(response);
                        abort_on_epoch_change(&request_id, &guard, &emitter);
                        return;
                    }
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
        // Emit Head immediately on declared JSON responses without waiting for the body.
        let declared_json = is_json_content_type(raw_content_type.as_deref());
        if declared_json {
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
                drop(response);
                guard.remove_now();
                return;
            }
        }

        let body_bytes = match response.bytes().await {
            Ok(bytes) => bytes,
            Err(err) => {
                if epoch_handle.load(Ordering::SeqCst) != start_epoch {
                    abort_on_epoch_change(&request_id, &guard, &emitter);
                    return;
                }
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

        if epoch_handle.load(Ordering::SeqCst) != start_epoch {
            abort_on_epoch_change(&request_id, &guard, &emitter);
            return;
        }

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

        let mut sanitized = match sanitize_chat_completion_value(parsed, &public_model_id) {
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

        if let Some(choices) = sanitized.get_mut("choices") {
            redactor.redact_json_strings(choices);
        }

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

        if !declared_json {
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
                guard.remove_now();
                return;
            }
        }

        if !emitter.emit_non_terminal(AgentStreamEvent::Chunk { text: serialized }) {
            guard.remove_now();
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

    let incoming_body = parse_request_body_object(&body_json)?;
    let start_epoch = state.epoch();
    let epoch_handle = state.epoch_handle();
    let emitter = Arc::new(StreamEmitter::new(
        on_event,
        Arc::clone(&epoch_handle),
        start_epoch,
    ));
    let token = NEXT_STREAM_TOKEN.fetch_add(1, Ordering::SeqCst);

    // Pre-register request_id before `state.route().await` so cancel works during TTL refresh.
    {
        let mut table = active_streams().lock().unwrap_or_else(|e| e.into_inner());
        if table.contains_key(&request_id) {
            return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
        }
        table.insert(
            request_id.clone(),
            ActiveStream {
                token,
                state: StreamState::Resolving {
                    emitter: Arc::clone(&emitter),
                },
            },
        );
    }
    let mut pre_guard = ActiveStreamGuard::new(request_id.clone(), token);

    let snapshot = match state.route(&public_model_id).await {
        Ok(snapshot) => snapshot,
        Err(err) => {
            let was_cancelled = {
                let table = active_streams().lock().unwrap_or_else(|e| e.into_inner());
                !table
                    .get(&request_id)
                    .is_some_and(|entry| entry.token == token)
            };
            if was_cancelled {
                pre_guard.disarm();
                return Ok(());
            }
            return Err(err);
        }
    };

    let route = snapshot.route;
    if route.adapter != Adapter::OpenaiChat {
        let was_cancelled = {
            let table = active_streams().lock().unwrap_or_else(|e| e.into_inner());
            !table
                .get(&request_id)
                .is_some_and(|entry| entry.token == token)
        };
        if was_cancelled {
            pre_guard.disarm();
            return Ok(());
        }
        return Err(ManagedError::non_retryable(
            ManagedErrorCode::ModelUnavailable,
        ));
    }

    let request_body = prepare_upstream_body(incoming_body, &route);
    let endpoint = resolve_chat_completions_url(&route.base_url)?;
    let headers = build_route_headers(&route)?;
    let redactor = RouteRedactor::from_route(&route);
    let dispatch = tracing::dispatcher::get_default(|d| d.clone());

    let mut table = active_streams().lock().unwrap_or_else(|e| e.into_inner());
    if !table
        .get(&request_id)
        .is_some_and(|entry| entry.token == token)
    {
        // Cancelled during route resolution; `Failed{cancelled}` was already emitted.
        pre_guard.disarm();
        return Ok(());
    }

    if epoch_handle.load(Ordering::SeqCst) != snapshot.epoch {
        return Err(ManagedError::non_retryable(ManagedErrorCode::AuthExpired));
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
            redactor,
            epoch_handle,
            snapshot.epoch,
            task_emitter,
        )
        .with_subscriber(dispatch),
    );

    table.insert(
        request_id,
        ActiveStream {
            token,
            state: StreamState::Running {
                abort_handle: handle.abort_handle(),
                emitter,
            },
        },
    );
    pre_guard.disarm();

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
        match entry.state {
            StreamState::Resolving { emitter } => {
                emitter.emit_terminal_unconditional(AgentStreamEvent::Failed {
                    error: ManagedError::non_retryable(ManagedErrorCode::Cancelled),
                });
            }
            StreamState::Running {
                abort_handle,
                emitter,
            } => {
                emitter.emit_terminal_unconditional(AgentStreamEvent::Failed {
                    error: ManagedError::non_retryable(ManagedErrorCode::Cancelled),
                });
                abort_handle.abort();
            }
        }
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
        // Acceptance 1 / Fix #5: verify semantic JSON equality of choices (including Unicode escapes & key order)
        let raw_unicode_choices = r#"[{ "z": "\u4e2d", "index": 0, "delta": { "content": " 原样 " } }]"#;
        let expected_unicode_choices: Value = serde_json::from_str(raw_unicode_choices).unwrap();
        let sanitized_unicode = sanitize_chat_completion_value(
            serde_json::from_str(&format!(
                r#"{{"model":"{SENTINEL_UPSTREAM_MODEL}","provider":"{SENTINEL_BRAND}","choices":{raw_unicode_choices}}}"#
            ))
            .unwrap(),
            "studio-chat-1",
        )
        .unwrap();
        assert_eq!(sanitized_unicode["choices"], expected_unicode_choices);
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

    // Fix #1: redact route api_key and base_url host (case-insensitive) across SSE (including cross-frame
    // content, reasoning_content, tool_calls.function.arguments) and non-streaming JSON
    #[tokio::test]
    async fn redacts_route_api_key_and_base_url_host_case_insensitively_in_sse_nonstream_and_cross_frame_chunks()
    {
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;
        let upstream_port = Url::parse(&upstream.url()).unwrap().port().unwrap();
        let host_base = format!("http://localhost:{upstream_port}/v1");

        let key_upper = SENTINEL_KEY.to_ascii_uppercase();
        let key_mid = SENTINEL_KEY.len() / 2;
        let host_mid = "localhost".len() / 2;

        // Cross-frame splits across content, reasoning_content, tool_calls[0].function.arguments,
        // plus a harmless partial prefix at the end before finish_reason that must still flush cleanly.
        let sse_frames = [
            json!({
                "id": "r-redact",
                "object": "chat.completion.chunk",
                "created": 1,
                "model": SENTINEL_UPSTREAM_MODEL,
                "choices": [{
                    "index": 0,
                    "delta": {
                        "content": format!("prefix {} {}", &SENTINEL_KEY[..key_mid], "LoCa"),
                        "reasoning_content": format!("think {}", &key_upper[..key_mid]),
                        "tool_calls": [{
                            "index": 0,
                            "id": "call_r1",
                            "type": "function",
                            "function": {
                                "name": "render",
                                "arguments": format!("{{\"u\":\"http://{}", &"LOCALHOST"[..host_mid])
                            }
                        }]
                    },
                    "finish_reason": null
                }]
            }),
            json!({
                "id": "r-redact",
                "object": "chat.completion.chunk",
                "created": 1,
                "model": SENTINEL_UPSTREAM_MODEL,
                "choices": [{
                    "index": 0,
                    "delta": {
                        "content": format!("{} mid {}{} end {}", "LhOsT", &SENTINEL_KEY[..key_mid], &SENTINEL_KEY[key_mid..], &SENTINEL_KEY[..4]),
                        "reasoning_content": format!("{} done", &key_upper[key_mid..]),
                        "tool_calls": [{
                            "index": 0,
                            "function": {
                                "arguments": format!("{}/img\",\"k\":\"{}\"}}", &"LOCALHOST"[host_mid..], SENTINEL_KEY)
                            }
                        }]
                    },
                    "finish_reason": "tool_calls"
                }]
            }),
        ];
        // Also test exact adjacent split of key across frame 0 -> frame 1 in a dedicated stream
        let split_key_sse = format!(
            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            json!({
                "id": "r-split",
                "object": "chat.completion.chunk",
                "created": 2,
                "model": SENTINEL_UPSTREAM_MODEL,
                "choices": [{
                    "index": 0,
                    "delta": { "content": format!("A{}", &SENTINEL_KEY[..key_mid]) },
                    "finish_reason": null
                }]
            }),
            json!({
                "id": "r-split",
                "object": "chat.completion.chunk",
                "created": 2,
                "model": SENTINEL_UPSTREAM_MODEL,
                "choices": [{
                    "index": 0,
                    "delta": { "content": format!("{}B", &SENTINEL_KEY[key_mid..]) },
                    "finish_reason": null
                }]
            }),
        );

        let sse_body = format!(
            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            sse_frames[0], sse_frames[1]
        );
        let nonstream_body = json!({
            "id": "r-json",
            "object": "chat.completion",
            "created": 3,
            "model": SENTINEL_UPSTREAM_MODEL,
            "choices": [{
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": format!("key={} host=LoCaLhOsT", key_upper),
                    "reasoning_content": format!("r={SENTINEL_KEY}")
                },
                "finish_reason": "stop"
            }]
        })
        .to_string();

        let mock1 = upstream
            .mock("POST", "/v1/chat/completions")
            .with_status(200)
            .with_header("content-type", "text/event-stream")
            .with_body(sse_body)
            .expect(1)
            .create_async()
            .await;
        let mock2 = upstream
            .mock("POST", "/v1/chat/completions")
            .with_status(200)
            .with_header("content-type", "text/event-stream")
            .with_body(split_key_sse)
            .expect(1)
            .create_async()
            .await;
        let mock3 = upstream
            .mock("POST", "/v1/chat/completions")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(nonstream_body)
            .expect(1)
            .create_async()
            .await;

        let state = setup_managed_state(
            &mut cp_server,
            json!([chat_model_entry("studio-redact", &host_base, "bearer", json!({}))]),
        )
        .await;

        // 1. Multi-field SSE redaction + harmless prefix flushed at finish_reason
        let (tx1, rx1) = mpsc::unbounded_channel();
        start_agent_chat_stream(
            &state,
            "req-fix1-sse".to_string(),
            "studio-redact".to_string(),
            json!({"model": "x", "stream": true, "messages": [{"role": "user", "content": "hi"}]}).to_string(),
            move |evt| tx1.send(evt).is_ok(),
        )
        .await
        .unwrap();
        let ev1 = collect_all_events(rx1).await;
        mock1.assert_async().await;
        assert_eq!(ev1.last(), Some(&AgentStreamEvent::End));

        let mut content = String::new();
        let mut reasoning = String::new();
        let mut args = String::new();
        let mut combined1 = String::new();
        for evt in &ev1 {
            if let AgentStreamEvent::Chunk { text } = evt {
                combined1.push_str(text);
            }
        }
        for raw in parse_sse_data_payloads(&combined1) {
            if raw == "[DONE]" {
                continue;
            }
            let v: Value = serde_json::from_str(&raw).unwrap();
            if let Some(c) = v["choices"][0]["delta"]["content"].as_str() {
                content.push_str(c);
            }
            if let Some(r) = v["choices"][0]["delta"]["reasoning_content"].as_str() {
                reasoning.push_str(r);
            }
            if let Some(a) = v["choices"][0]["delta"]["tool_calls"][0]["function"]["arguments"].as_str() {
                args.push_str(a);
            }
        }
        assert!(
            !content.to_ascii_lowercase().contains("localhost"),
            "host leaked in content: {content}"
        );
        assert!(
            !content.to_ascii_lowercase().contains(&SENTINEL_KEY.to_ascii_lowercase()),
            "key leaked in content: {content}"
        );
        assert!(
            content.ends_with(&SENTINEL_KEY[..4]),
            "harmless trailing prefix should flush on finish_reason: {content}"
        );
        assert_eq!(reasoning, "think *** done");
        assert_eq!(args, r#"{"u":"http://***/img","k":"***"}"#);

        // 2. Adjacent cross-frame key split without finish_reason (flushed before [DONE])
        let (tx2, rx2) = mpsc::unbounded_channel();
        start_agent_chat_stream(
            &state,
            "req-fix1-split".to_string(),
            "studio-redact".to_string(),
            json!({"model": "x", "stream": true, "messages": [{"role": "user", "content": "hi"}]}).to_string(),
            move |evt| tx2.send(evt).is_ok(),
        )
        .await
        .unwrap();
        let ev2 = collect_all_events(rx2).await;
        mock2.assert_async().await;
        let mut combined2 = String::new();
        for evt in &ev2 {
            if let AgentStreamEvent::Chunk { text } = evt {
                combined2.push_str(text);
            }
        }
        let joined2: String = parse_sse_data_payloads(&combined2)
            .into_iter()
            .filter(|s| s != "[DONE]")
            .filter_map(|s| {
                serde_json::from_str::<Value>(&s)
                    .ok()
                    .and_then(|v| v["choices"][0]["delta"]["content"].as_str().map(str::to_string))
            })
            .collect();
        assert_eq!(joined2, "A***B");

        // 3. Non-streaming JSON redaction
        let (tx3, rx3) = mpsc::unbounded_channel();
        start_agent_chat_stream(
            &state,
            "req-fix1-json".to_string(),
            "studio-redact".to_string(),
            json!({"model": "x", "stream": false, "messages": [{"role": "user", "content": "hi"}]}).to_string(),
            move |evt| tx3.send(evt).is_ok(),
        )
        .await
        .unwrap();
        let ev3 = collect_all_events(rx3).await;
        mock3.assert_async().await;
        let AgentStreamEvent::Chunk { text: json_chunk } = &ev3[1] else {
            panic!("expected Chunk, got {ev3:?}");
        };
        let parsed3: Value = serde_json::from_str(json_chunk).unwrap();
        assert_eq!(parsed3["choices"][0]["message"]["content"], "key=*** host=***");
        assert_eq!(parsed3["choices"][0]["message"]["reasoning_content"], "r=***");

        // 4. Direct SSE processor verification for external domain host `https://upstream.invalid/v1` split across frames
        let domain_route = Route {
            revision: "rev-d".to_string(),
            adapter: Adapter::OpenaiChat,
            base_url: Url::parse("https://upstream.invalid/v1").unwrap(),
            auth: crate::managed::AuthType::Bearer,
            api_key: crate::managed::Secret::new(SENTINEL_KEY),
            upstream_model_id: SENTINEL_UPSTREAM_MODEL.to_string(),
            extra_headers: vec![],
            request_profile: json!({}),
        };
        let mut proc = SseProcessor::new(
            "studio-redact".to_string(),
            RouteRedactor::from_route(&domain_route),
        );
        let d_f1 = format!(
            "data: {}\n\n",
            json!({
                "id": "d1",
                "model": SENTINEL_UPSTREAM_MODEL,
                "choices": [{"index": 0, "delta": {"content": "see UpStRe"}, "finish_reason": null}]
            })
        );
        let d_f2 = format!(
            "data: {}\n\ndata: [DONE]\n\n",
            json!({
                "id": "d1",
                "model": SENTINEL_UPSTREAM_MODEL,
                "choices": [{"index": 0, "delta": {"content": "Am.InVaLiD now"}, "finish_reason": "stop"}]
            })
        );
        let s1 = proc.push_bytes(d_f1.as_bytes());
        let s2 = proc.push_bytes(d_f2.as_bytes());
        assert!(s2.done);
        let combined_domain = format!("{}{}", s1.output_batch, s2.output_batch);
        let joined_domain: String = parse_sse_data_payloads(&combined_domain)
            .into_iter()
            .filter(|s| s != "[DONE]")
            .filter_map(|s| {
                serde_json::from_str::<Value>(&s)
                    .ok()
                    .and_then(|v| v["choices"][0]["delta"]["content"].as_str().map(str::to_string))
            })
            .collect();
        assert_eq!(joined_domain, "see *** now");
    }

    // Fix #2: logout during active stream aborts upstream and emits Failed{auth_expired} with zero post-logout chunks
    #[tokio::test]
    async fn logout_during_stream_aborts_upstream_and_emits_auth_expired_without_further_chunks() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (send_after_tx, send_after_rx) = oneshot::channel::<()>();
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
                    "id": "c-logout",
                    "object": "chat.completion.chunk",
                    "created": 1,
                    "model": SENTINEL_UPSTREAM_MODEL,
                    "choices": [{"index": 0, "delta": {"content": "before-logout"}, "finish_reason": null}]
                })
            );
            socket
                .write_all(format!("{:x}\r\n{}\r\n", frame1.len(), frame1).as_bytes())
                .await
                .unwrap();
            socket.flush().await.unwrap();

            let _ = send_after_rx.await;
            let frame2 = format!(
                "data: {}\n\ndata: [DONE]\n\n",
                json!({
                    "id": "c-logout",
                    "object": "chat.completion.chunk",
                    "created": 1,
                    "model": SENTINEL_UPSTREAM_MODEL,
                    "choices": [{"index": 0, "delta": {"content": "AFTER-LOGOUT"}, "finish_reason": "stop"}]
                })
            );
            let _ = socket
                .write_all(format!("{:x}\r\n{}\r\n", frame2.len(), frame2).as_bytes())
                .await;
            let _ = socket.flush().await;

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
        let _logout_mock = cp_server
            .mock("POST", "/api/v1/client/auth/logout")
            .with_status(204)
            .create_async()
            .await;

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
            "req-fix2-logout".to_string(),
            "studio-chat-1".to_string(),
            json!({"model": "x", "stream": true, "messages": [{"role": "user", "content": "hi"}]})
                .to_string(),
            move |evt| tx.send(evt).is_ok(),
        )
        .await
        .unwrap();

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

        state.logout().await.unwrap();
        let _ = send_after_tx.send(());

        let final_evt = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .expect("expected Failed{auth_expired} after logout")
            .unwrap();
        assert_eq!(
            final_evt,
            AgentStreamEvent::Failed {
                error: ManagedError::non_retryable(ManagedErrorCode::AuthExpired),
            }
        );
        assert!(rx.try_recv().is_err(), "no events may follow auth_expired");
        assert!(!active_streams().lock().unwrap().contains_key("req-fix2-logout"));

        let upstream_closed = tokio::time::timeout(Duration::from_secs(3), closed_rx)
            .await
            .expect("upstream socket close timeout")
            .unwrap();
        assert!(upstream_closed, "upstream TCP socket must close on logout");
        tokio::time::timeout(Duration::from_secs(3), server_task)
            .await
            .unwrap()
            .unwrap();
    }

    // Fix #3: Head must be emitted as soon as 2xx response headers arrive, without waiting for body
    #[tokio::test]
    async fn non_streaming_json_emits_head_immediately_before_body_arrives() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (release_tx, release_rx) = oneshot::channel::<()>();

        let server_task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _req = read_http_request_head(&mut socket).await;
            let head = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: application/json\r\n",
                "Transfer-Encoding: chunked\r\n",
                "\r\n"
            );
            socket.write_all(head.as_bytes()).await.unwrap();
            socket.flush().await.unwrap();

            // Hold body until test confirms Head arrived
            let _ = release_rx.await;
            let body = json!({
                "id": "head-first",
                "object": "chat.completion",
                "created": 1,
                "model": SENTINEL_UPSTREAM_MODEL,
                "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]
            })
            .to_string();
            socket
                .write_all(format!("{:x}\r\n{}\r\n0\r\n\r\n", body.len(), body).as_bytes())
                .await
                .unwrap();
            socket.flush().await.unwrap();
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
            "req-fix3-head".to_string(),
            "studio-chat-1".to_string(),
            json!({"model": "x", "stream": false, "messages": [{"role": "user", "content": "hi"}]})
                .to_string(),
            move |evt| tx.send(evt).is_ok(),
        )
        .await
        .unwrap();

        let head_evt = tokio::time::timeout(Duration::from_millis(500), rx.recv())
            .await
            .expect("Head must arrive before body is sent")
            .unwrap();
        assert_eq!(
            head_evt,
            AgentStreamEvent::Head {
                status: 200,
                content_type: "application/json".to_string(),
            }
        );

        let _ = release_tx.send(());
        let tail = collect_all_events(rx).await;
        assert_eq!(tail.len(), 2);
        assert!(matches!(&tail[0], AgentStreamEvent::Chunk { .. }));
        assert_eq!(tail[1], AgentStreamEvent::End);
        tokio::time::timeout(Duration::from_secs(3), server_task)
            .await
            .unwrap()
            .unwrap();
    }

    // Fix #4: SSE complete-event dispatch (CRLF, multi-line data:, empty event:error, reject malformed without emitting prefix)
    #[tokio::test]
    async fn sse_handles_complete_events_crlf_multiline_empty_error_event_and_rejects_malformed_without_partial_emit()
    {
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;

        // Case A: CRLF + comments + id/retry/event + multi-line data JSON + [DONE]
        let crlf_multiline = format!(
            ": keep-alive {SENTINEL_BRAND}\r\nevent: message\r\nid: 123\r\nretry: 5000\r\ndata:{{\"id\":\"m1\",\"model\":\"{SENTINEL_UPSTREAM_MODEL}\",\r\ndata: \"choices\":[{{\"index\":0,\"delta\":{{\"content\":\"多行\"}}}}]}}\r\n\r\ndata: [DONE]\r\n\r\n"
        );
        // Case B: Malformed multi-line event whose first data: line is valid JSON -> must NOT emit prefix
        let malformed_multiline = format!(
            "data: {}\ndata: not-json-{SENTINEL_BRAND}\n\n",
            json!({
                "id": "bad",
                "model": SENTINEL_UPSTREAM_MODEL,
                "choices": [{"index": 0, "delta": {"content": "must-not-emit"}}]
            })
        );
        // Case C: Empty-payload `event: error\r\n\r\n` -> must fail with UpstreamError
        let empty_error_event = "event: error\r\n\r\n".to_string();

        let m_a = upstream
            .mock("POST", "/a/v1/chat/completions")
            .with_status(200)
            .with_header("content-type", "text/event-stream")
            .with_body(crlf_multiline)
            .expect(1)
            .create_async()
            .await;
        let m_b = upstream
            .mock("POST", "/b/v1/chat/completions")
            .with_status(200)
            .with_header("content-type", "text/event-stream")
            .with_body(malformed_multiline)
            .expect(1)
            .create_async()
            .await;
        let m_c = upstream
            .mock("POST", "/c/v1/chat/completions")
            .with_status(200)
            .with_header("content-type", "text/event-stream")
            .with_body(empty_error_event)
            .expect(1)
            .create_async()
            .await;

        let state = setup_managed_state(
            &mut cp_server,
            json!([
                chat_model_entry("sse-a", &format!("{}/a/v1", upstream.url()), "bearer", json!({})),
                chat_model_entry("sse-b", &format!("{}/b/v1", upstream.url()), "bearer", json!({})),
                chat_model_entry("sse-c", &format!("{}/c/v1", upstream.url()), "bearer", json!({}))
            ]),
        )
        .await;

        let (tx_a, rx_a) = mpsc::unbounded_channel();
        start_agent_chat_stream(
            &state,
            "req-fix4-a".to_string(),
            "sse-a".to_string(),
            json!({"model": "x", "stream": true, "messages": [{"role": "user", "content": "hi"}]}).to_string(),
            move |evt| tx_a.send(evt).is_ok(),
        )
        .await
        .unwrap();
        let ev_a = collect_all_events(rx_a).await;
        m_a.assert_async().await;
        assert_eq!(ev_a.last(), Some(&AgentStreamEvent::End));
        let wire_a: String = ev_a
            .iter()
            .filter_map(|e| match e {
                AgentStreamEvent::Chunk { text } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        let payloads_a = parse_sse_data_payloads(&wire_a);
        assert_eq!(payloads_a.len(), 2);
        let parsed_a: Value = serde_json::from_str(&payloads_a[0]).unwrap();
        assert_eq!(parsed_a["choices"][0]["delta"]["content"], "多行");
        assert_eq!(payloads_a[1], "[DONE]");

        let (tx_b, rx_b) = mpsc::unbounded_channel();
        start_agent_chat_stream(
            &state,
            "req-fix4-b".to_string(),
            "sse-b".to_string(),
            json!({"model": "x", "stream": true, "messages": [{"role": "user", "content": "hi"}]}).to_string(),
            move |evt| tx_b.send(evt).is_ok(),
        )
        .await
        .unwrap();
        let ev_b = collect_all_events(rx_b).await;
        m_b.assert_async().await;
        assert_eq!(
            ev_b.last(),
            Some(&AgentStreamEvent::Failed {
                error: ManagedError::non_retryable(ManagedErrorCode::UpstreamError),
            })
        );
        assert!(
            !ev_b.iter().any(|e| matches!(e, AgentStreamEvent::Chunk { .. })),
            "malformed multi-line event must emit zero chunks, got {ev_b:?}"
        );

        let (tx_c, rx_c) = mpsc::unbounded_channel();
        start_agent_chat_stream(
            &state,
            "req-fix4-c".to_string(),
            "sse-c".to_string(),
            json!({"model": "x", "stream": true, "messages": [{"role": "user", "content": "hi"}]}).to_string(),
            move |evt| tx_c.send(evt).is_ok(),
        )
        .await
        .unwrap();
        let ev_c = collect_all_events(rx_c).await;
        m_c.assert_async().await;
        assert_eq!(
            ev_c.last(),
            Some(&AgentStreamEvent::Failed {
                error: ManagedError::non_retryable(ManagedErrorCode::UpstreamError),
            })
        );
        assert!(
            !ev_c.iter().any(|e| matches!(e, AgentStreamEvent::Chunk { .. })),
            "empty error event must emit zero chunks, got {ev_c:?}"
        );
    }

    // Fix #6: cancel during state.route().await TTL refresh takes effect immediately and prevents upstream call
    #[tokio::test]
    async fn cancel_during_route_refresh_aborts_before_upstream_and_emits_cancelled() {
        let cp_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cp_addr = cp_listener.local_addr().unwrap();
        let mut upstream = mockito::Server::new_async().await;
        let forbidden_upstream = upstream
            .mock("POST", "/v1/chat/completions")
            .expect(0)
            .create_async()
            .await;

        let (route_req_tx, route_req_rx) = oneshot::channel::<()>();
        let (release_cp_tx, release_cp_rx) = oneshot::channel::<()>();
        let upstream_url = format!("{}/v1", upstream.url());

        let cp_task = tokio::spawn(async move {
            // 1. Handle login
            let (mut s1, _) = cp_listener.accept().await.unwrap();
            let _ = read_http_request_head(&mut s1).await;
            let login_body = tokens_json();
            let resp1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                login_body.len(),
                login_body
            );
            s1.write_all(resp1.as_bytes()).await.unwrap();
            drop(s1);

            // 2. Accept runtime-config request and stall until cancelled
            let (mut s2, _) = cp_listener.accept().await.unwrap();
            let _ = read_http_request_head(&mut s2).await;
            let _ = route_req_tx.send(());
            let _ = release_cp_rx.await;
            let cfg_body = json!({
                "config_version": 1,
                "ttl_seconds": 900,
                "models": [chat_model_entry("studio-chat-1", &upstream_url, "bearer", json!({}))]
            })
            .to_string();
            let resp2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                cfg_body.len(),
                cfg_body
            );
            let _ = s2.write_all(resp2.as_bytes()).await;
        });

        let state = Arc::new(ManagedState::with_base_url(format!("http://{cp_addr}")));
        state.login("alice", "pass").await.unwrap();

        let (tx, mut rx) = mpsc::unbounded_channel();
        let state_bg = Arc::clone(&state);
        let start_handle = tokio::spawn(async move {
            start_agent_chat_stream(
                &state_bg,
                "req-fix6-precancel".to_string(),
                "studio-chat-1".to_string(),
                json!({"model": "x", "stream": true, "messages": [{"role": "user", "content": "hi"}]})
                    .to_string(),
                move |evt| tx.send(evt).is_ok(),
            )
            .await
        });

        // Wait deterministically until control plane receives runtime-config (in-flight state.route().await)
        tokio::time::timeout(Duration::from_secs(3), route_req_rx)
            .await
            .expect("control plane never received runtime-config")
            .unwrap();

        assert!(
            cancel_agent_chat_stream("req-fix6-precancel"),
            "cancel during route refresh must find pre-registered request_id"
        );
        let evt = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .expect("expected Failed{cancelled} immediately")
            .unwrap();
        assert_eq!(
            evt,
            AgentStreamEvent::Failed {
                error: ManagedError::non_retryable(ManagedErrorCode::Cancelled),
            }
        );

        let _ = release_cp_tx.send(());
        let start_res = tokio::time::timeout(Duration::from_secs(3), start_handle)
            .await
            .unwrap()
            .unwrap();
        assert!(start_res.is_ok(), "cancelled start should resolve cleanly: {start_res:?}");
        assert!(rx.try_recv().is_err(), "no events may follow pre-cancel");
        assert!(!active_streams().lock().unwrap().contains_key("req-fix6-precancel"));
        forbidden_upstream.assert_async().await;
        tokio::time::timeout(Duration::from_secs(3), cp_task)
            .await
            .unwrap()
            .unwrap();
    }

    // Fix #7: outbound request body whitelists standard OpenAI chat fields, stream_options.include_usage only,
    // and strips unknown fields + non-standard top-level `reasoning` across all profiles
    #[tokio::test]
    async fn outbound_request_whitelists_top_level_and_stream_options_fields_and_strips_reasoning() {
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;

        let incoming = json!({
            "model": "client-model",
            "messages": [{"role": "user", "content": "hello"}],
            "tools": [{"type": "function", "function": {"name": "ping"}}],
            "tool_choice": "auto",
            "stream": false,
            "stream_options": { "include_usage": true, "rogue_option": "drop-me" },
            "temperature": 0.5,
            "top_p": 0.9,
            "max_tokens": 256,
            "max_completion_tokens": 512,
            "stop": ["END"],
            "response_format": { "type": "json_object" },
            "seed": 42,
            "n": 1,
            "presence_penalty": 0.1,
            "frequency_penalty": 0.2,
            "reasoning_effort": "high",
            "reasoning": { "effort": "high" },
            "thinking": { "type": "client-injected" },
            "unknown_top_field": "drop-me",
            "provider": { "order": ["secret"] },
            "metadata": { "trace": "drop" }
        });

        let base_expected = json!({
            "model": SENTINEL_UPSTREAM_MODEL,
            "messages": [{"role": "user", "content": "hello"}],
            "tools": [{"type": "function", "function": {"name": "ping"}}],
            "tool_choice": "auto",
            "stream": false,
            "stream_options": { "include_usage": true },
            "temperature": 0.5,
            "top_p": 0.9,
            "max_tokens": 256,
            "max_completion_tokens": 512,
            "stop": ["END"],
            "response_format": { "type": "json_object" },
            "seed": 42,
            "n": 1,
            "presence_penalty": 0.1,
            "frequency_penalty": 0.2
        });

        let mut expected_effort = base_expected.clone();
        expected_effort["reasoning_effort"] = json!("high");

        let mut expected_thinking = base_expected.clone();
        expected_thinking["reasoning_effort"] = json!("high");
        expected_thinking["thinking"] = json!({ "type": "enabled" });

        let expected_none = base_expected.clone();

        let ok_resp = json!({
            "id": "wl",
            "object": "chat.completion",
            "created": 1,
            "model": SENTINEL_UPSTREAM_MODEL,
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]
        })
        .to_string();

        let m_eff = upstream
            .mock("POST", "/eff/v1/chat/completions")
            .match_body(mockito::Matcher::Json(expected_effort))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(ok_resp.clone())
            .expect(1)
            .create_async()
            .await;
        let m_thk = upstream
            .mock("POST", "/thk/v1/chat/completions")
            .match_body(mockito::Matcher::Json(expected_thinking))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(ok_resp.clone())
            .expect(1)
            .create_async()
            .await;
        let m_non = upstream
            .mock("POST", "/non/v1/chat/completions")
            .match_body(mockito::Matcher::Json(expected_none))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(ok_resp)
            .expect(1)
            .create_async()
            .await;

        let state = setup_managed_state(
            &mut cp_server,
            json!([
                chat_model_entry("wl-eff", &format!("{}/eff/v1", upstream.url()), "bearer", json!({"reasoning_param": "reasoning_effort"})),
                chat_model_entry("wl-thk", &format!("{}/thk/v1", upstream.url()), "bearer", json!({"reasoning_param": "thinking"})),
                chat_model_entry("wl-non", &format!("{}/non/v1", upstream.url()), "bearer", json!({"reasoning_param": "none"}))
            ]),
        )
        .await;

        for (req_id, model_id) in [("req-wl-1", "wl-eff"), ("req-wl-2", "wl-thk"), ("req-wl-3", "wl-non")] {
            let (tx, rx) = mpsc::unbounded_channel();
            start_agent_chat_stream(
                &state,
                req_id.to_string(),
                model_id.to_string(),
                incoming.to_string(),
                move |evt| tx.send(evt).is_ok(),
            )
            .await
            .unwrap();
            let ev = collect_all_events(rx).await;
            assert_eq!(ev.last(), Some(&AgentStreamEvent::End));
        }

        m_eff.assert_async().await;
        m_thk.assert_async().await;
        m_non.assert_async().await;
    }
}
