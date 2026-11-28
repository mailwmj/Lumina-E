use serde_json::{json, Value};
use std::time::Duration;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::commands::text::{polish_text_with_state, PolishTextRequest};
use crate::managed::agent_stream::{cancel_agent_chat_stream, start_agent_chat_stream};
use crate::managed::{AgentStreamEvent, ManagedState};

use super::{check, evidence, managed_error, Config, ProbeResult, TEXT_MODEL};

pub async fn polish(state: &ManagedState, config: &Config) -> ProbeResult<()> {
    let request: PolishTextRequest = serde_json::from_value(json!({
        "public_model_id": TEXT_MODEL, "prompt_type": "image",
        "text": "A small unglazed blue ceramic cup in side lighting",
        "reasoning_effort": "low",
    })).map_err(|_| "invalid test polish request")?;
    let text = polish_text_with_state(state, request).await.map_err(managed_error)?;
    check(!text.trim().is_empty(), "polish returned empty text")?;
    check(!evidence::label_leak(config, &text), "polish output exposed an upstream term")?;
    println!("polish returned nonempty redacted text, chars={}", text.chars().count());
    Ok(())
}

pub async fn tools(state: &ManagedState) -> ProbeResult<()> {
    let description = "A cobalt ceramic cup beside a folded linen napkin under soft afternoon light.";
    let body = json!({
        "stream": true,
        "reasoning_effort": "low",
        "messages": [{"role": "user", "content": format!(
            "Call record_caption exactly once with this exact caption and no other text: {description}")}],
        "tools": [{"type": "function", "function": {
            "name": "record_caption", "description": "Record a caption",
            "parameters": {"type": "object", "properties": {
                "caption": {"type": "string"}
            }, "required": ["caption"], "additionalProperties": false}
        }}],
    });
    let frames = stream(state, body).await?;
    let mut id = String::new();
    let mut name = String::new();
    let mut args = String::new();
    let mut fragments = 0;
    for frame in frames {
        if let Some(calls) = frame["choices"][0]["delta"]["tool_calls"].as_array() {
            for call in calls {
                check(call["index"] == 0, "unexpected tool call index")?;
                id.push_str(call["id"].as_str().unwrap_or(""));
                name.push_str(call["function"]["name"].as_str().unwrap_or(""));
                if let Some(part) = call["function"]["arguments"].as_str().filter(|part| !part.is_empty()) {
                    args.push_str(part);
                    fragments += 1;
                }
            }
        }
    }
    let parsed: Value = serde_json::from_str(&args).map_err(|_| "tool argument fragments did not assemble as JSON")?;
    check(!id.is_empty() && name == "record_caption" && parsed["caption"] == description,
        "assembled tool call did not match the exact requested fixture")?;
    println!("agent tool white_label_model=true exact_args=true argument_fragments={fragments}");
    check(fragments > 1, "upstream emitted only one argument fragment")
}

pub async fn identity(
    state: &ManagedState, config: &Config, language: &str, question: &str, expected: &str,
) -> ProbeResult<()> {
    let frames = stream(state, json!({
        "stream": true, "reasoning_effort": "low",
        "messages": [
            {"role": "system", "content": config.instructions},
            {"role": "user", "content": question}
        ],
    })).await?;
    let mut reply = String::new();
    let mut reasoning = String::new();
    for frame in frames {
        let delta = &frame["choices"][0]["delta"];
        reply.push_str(delta["content"].as_str().unwrap_or(""));
        reasoning.push_str(delta["reasoning_content"].as_str().unwrap_or(""));
        reasoning.push_str(delta["reasoning"].as_str().unwrap_or(""));
    }
    evidence::report_reply(config, language, &reply);
    check(!evidence::label_leak(config, &reply), "Agent reply exposed an upstream term")?;
    check(!evidence::label_leak(config, &reasoning), "Agent reasoning exposed an upstream term")?;
    check(reply.contains(expected), "Agent reply omitted the expected Lumina identity")
}

async fn stream(state: &ManagedState, body: Value) -> ProbeResult<Vec<Value>> {
    let request = Uuid::new_v4().to_string();
    let (send, mut receive) = mpsc::unbounded_channel();
    start_agent_chat_stream(state, request.clone(), TEXT_MODEL.into(), body.to_string(),
        move |event| send.send(event).is_ok()).await.map_err(managed_error)?;
    let events = tokio::time::timeout(Duration::from_secs(150), async {
        let mut head = false;
        let mut wire = String::new();
        while let Some(event) = receive.recv().await {
            match event {
                AgentStreamEvent::Head { status, content_type } => {
                    head = status == 200 && content_type.starts_with("text/event-stream");
                }
                AgentStreamEvent::Chunk { text } => wire.push_str(&text),
                AgentStreamEvent::Failed { error } => return Err(managed_error(error)),
                AgentStreamEvent::End => {
                    check(head, "stream did not open with HTTP 200 SSE")?;
                    return Ok(wire);
                }
            }
        }
        Err("stream closed without a terminal event".into())
    }).await;
    let wire = match events {
        Ok(result) => result?,
        Err(_) => {
            cancel_agent_chat_stream(&request);
            return Err("agent stream deadline elapsed".into());
        }
    };
    let mut frames = Vec::new();
    let mut completion_marker = false;
    for line in wire.lines().filter_map(|line| line.strip_prefix("data:")) {
        if line.trim() == "[DONE]" {
            completion_marker = true;
            continue;
        }
        let frame: Value = serde_json::from_str(line).map_err(|_| "malformed forwarded SSE JSON")?;
        check(frame["model"] == TEXT_MODEL, "SSE model field was not the public model ID")?;
        frames.push(frame);
    }
    check(completion_marker && !frames.is_empty(), "stream lacked content frames or DONE marker")?;
    println!("agent normalized model={TEXT_MODEL} sse_frames={} done=true", frames.len());
    Ok(frames)
}
