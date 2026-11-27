use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{Map, Value};
use tauri::State;
use tracing::{info, warn};
use uuid::Uuid;

use crate::ai::error::{map_reqwest_error, map_upstream_http_error};
use crate::ai::providers::image_input::load_local_reference_image;
use crate::ai::build_route_headers;
use crate::managed::agent_stream::{
    map_in_body_upstream_error, resolve_chat_completions_url, RouteRedactor, TextRequestProfile,
};
use crate::managed::{Adapter, ManagedError, ManagedErrorCode, ManagedState, Route};

const TEXT_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const TEXT_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, serde::Deserialize)]
pub struct PolishTextRequest {
    pub public_model_id: String,
    pub text: String,
    #[serde(default)]
    pub image_paths: Option<Vec<String>>,
    #[serde(default)]
    pub custom_prompt: Option<String>,
    // 视频元信息字段
    #[serde(default)]
    pub video_duration: Option<String>,
    #[serde(default)]
    pub video_resolution: Option<String>,
    #[serde(default)]
    pub video_aspect_ratio: Option<String>,
    #[serde(default)]
    pub video_shot_type: Option<String>,
    #[serde(default)]
    pub video_shot_size: Option<String>,
    #[serde(default)]
    pub video_angle: Option<String>,
    #[serde(default)]
    pub video_camera_movement: Option<String>,
    #[serde(default)]
    pub video_camera_speed: Option<String>,
    // 是否为首尾帧模式
    #[serde(default)]
    pub is_video_frame: Option<bool>,
    // 提示词模板类型：image、text 或 video，用于选择对应的默认模板
    #[serde(default)]
    pub prompt_type: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
pub struct GenerateTextRequest {
    pub public_model_id: String,
    pub text: String,
    #[serde(default)]
    pub image_paths: Option<Vec<String>>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

// 图片润色提示词模板的备用默认值（当用户未设置自定义模板时使用）
const BACKUP_TEXT_POLISH_TEMPLATE: &str = "你是专业的AI绘画提示词润色专家。我将为你提供待优化的原始AI绘画提示词（可能包含参考图片的@引用标记），请按照以下要求进行深度优化：
核心任务：深度理解原始提示词的核心语义和用户期望的视觉目标
视觉增强：从画面构图、风格流派、色彩调性、光影效果、主体元素、质感表现、氛围情绪等维度进行专业增强
AI适配：结合AI绘画工具的生成逻辑进行优化补充
输出要求：直接输出润色后的提示词，不需要任何解释或前缀说明
请直接输出优化后的提示词文本。";

// 文本节点润色提示词模板的备用默认值（当用户未设置自定义模板时使用）
const BACKUP_TEXT_NODE_POLISH_TEMPLATE: &str = "你是专业的文本提示词润色助手。我将为你提供一段需要交给文本模型处理的提示词，请按照以下要求优化：
保留原始任务、事实、限制条件、语气和输出要求，不擅自改变用户意图。
消除歧义与重复，补全必要的上下文、对象、步骤与验收条件，使指令清晰可执行。
使用结构化、自然且简洁的表达；只有原始内容确实需要时才补充合理细节。
只输出润色后的提示词，不解释修改过程，不添加前缀或结语。";

// 视频润色提示词模板的备用默认值（当用户未设置自定义模板时使用）
const BACKUP_VIDEO_POLISH_TEMPLATE: &str = "你是专业的 AI 视频生成提示词润色专家，具备丰富的镜头语言、视觉美学和 AI 生成适配经验。我将为你提供参考图片和待优化的原始 AI 视频提示词（可能为空），请严格遵循以下要求，完成深度优化，确保优化后的提示词精准适配 AI 视频生成工具，能直接生成符合预期的视觉效果：
核心前提：深度拆解原始提示词的核心语义、镜头逻辑、动态需求和视觉预期，不偏离用户核心诉求，不添加无关元素，同时弥补原始提示词的细节缺失。
优化核心维度（按需精准融入，不冗余，贴合 AI 生成特性）：
场景：明确环境、具体地点、背景细节（如天气、植被、建筑风格、空间层次），补充环境动态变化（如风吹，光影流动、烟雾飘动）；
时长：根据视频总时长，可拆分关键镜头时长分配；
景别：精准标注每段镜头景别（远景 / 全景 / 中景 / 近景 / 特写），明确景别切换逻辑，贴合内容节奏；
运镜：适配 AI 工具可实现的运镜方式（固定镜头、缓慢推进 / 拉远、平稳跟随、缓慢环绕、柔和摇镜等），标注运镜速度和幅度，避免复杂难实现的运镜；
角色 / 主体：详细描述外观细节、色彩、纹理、状态，明确表情、连贯动作及运动轨迹，突出主体辨识度；
情绪基调：精准定位整体情绪（紧张、压抑、温馨、科幻、惊悚等），并通过光影、色彩、动作强化情绪表达；
光影：明确光源类型（自然光 / 人工光 / 特殊光源）、光线方向、明暗对比，补充光影动态效果（如光斑移动、反光变化），增强画面层次感；
动作：细化主体及环境的连贯动作，标注动作速度、幅度，确保动态流畅自然，符合逻辑；
氛围：强化整体视觉氛围（写实、科幻、复古、梦幻、末日等），通过色彩、光影、环境细节统一氛围基调；
台词 / 旁白（按需）：简洁适配视频时长，贴合内容节奏，语言自然，符合整体情绪；
音效 / 配乐（按需）：明确背景音乐风格、环境音细节、特效音，贴合画面节奏和情绪，增强沉浸感。
AI 适配优化：结合主流 AI 视频生成工具的特性（时长限制、运镜兼容性、动态效果上限、细节渲染能力），优化提示词表述，避免模糊化描述，确保 AI 能精准解析，减少生成偏差；优先选择 AI 易实现的动态和光影效果，同时保留核心视觉诉求。
输出规范：仅输出润色后的完整视频提示词，无任何多余解释、前缀或后缀，语言简洁精准、逻辑清晰，镜头和动态描述连贯，可直接复制用于 AI 视频生成。";

#[derive(Debug, serde::Serialize)]
struct ChatMessage {
    role: String,
    content: ChatContent,
}

#[derive(Debug, serde::Serialize)]
#[serde(untagged)]
enum ChatContent {
    Text(String),
    Array(Vec<ContentPart>),
}

#[derive(Debug, serde::Serialize)]
struct ContentPart {
    #[serde(rename = "type")]
    part_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_url: Option<ImageUrl>,
}

#[derive(Debug, serde::Serialize)]
struct ImageUrl {
    url: String,
}

fn reference_image_label(index: usize) -> String {
    format!("图片 {}：", index + 1)
}

fn load_image_paths_as_data_urls(image_paths: &[String]) -> Result<Vec<String>, ManagedError> {
    let mut data_urls = Vec::with_capacity(image_paths.len());
    for source in image_paths {
        let image = load_local_reference_image(source)
            .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::InvalidInput))?;
        data_urls.push(format!(
            "data:{};base64,{}",
            image.mime_type,
            STANDARD.encode(&image.bytes)
        ));
    }
    Ok(data_urls)
}

fn assemble_chat_body(
    upstream_model_id: &str,
    messages: Vec<ChatMessage>,
    reasoning_effort: Option<&str>,
    profile: &TextRequestProfile,
) -> Result<Map<String, Value>, ManagedError> {
    let messages_value = serde_json::to_value(messages)
        .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::InvalidInput))?;
    let mut body = Map::new();
    body.insert(
        "model".to_string(),
        Value::String(upstream_model_id.to_string()),
    );
    body.insert("messages".to_string(), messages_value);
    body.insert("stream".to_string(), Value::Bool(false));
    if let Some(effort) = reasoning_effort.map(str::trim).filter(|s| !s.is_empty()) {
        body.insert(
            "reasoning_effort".to_string(),
            Value::String(effort.to_string()),
        );
    }
    profile.apply_to_chat_body(&mut body);
    Ok(body)
}

fn build_generate_text_chat_body(
    request: &GenerateTextRequest,
    upstream_model_id: &str,
    profile: &TextRequestProfile,
) -> Result<Map<String, Value>, ManagedError> {
    let image_paths = request.image_paths.as_deref().unwrap_or(&[]);
    if request.text.trim().is_empty() && image_paths.is_empty() {
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    }

    let images = load_image_paths_as_data_urls(image_paths)?;
    let content = if images.is_empty() {
        ChatContent::Text(request.text.clone())
    } else {
        let mut parts = Vec::with_capacity(images.len() * 2 + 1);
        for (index, image_url) in images.into_iter().enumerate() {
            parts.push(ContentPart {
                part_type: "text".to_string(),
                text: Some(reference_image_label(index)),
                image_url: None,
            });
            parts.push(ContentPart {
                part_type: "image_url".to_string(),
                text: None,
                image_url: Some(ImageUrl { url: image_url }),
            });
        }
        if !request.text.trim().is_empty() {
            parts.push(ContentPart {
                part_type: "text".to_string(),
                text: Some(request.text.clone()),
                image_url: None,
            });
        }
        ChatContent::Array(parts)
    };

    assemble_chat_body(
        upstream_model_id,
        vec![ChatMessage {
            role: "user".to_string(),
            content,
        }],
        request.reasoning_effort.as_deref(),
        profile,
    )
}

// 构建视频元信息前缀提示词（仅包含必须由用户选择的固定参数）
fn build_video_metadata_prefix(
    duration: Option<&str>,
    resolution: Option<&str>,
    aspect_ratio: Option<&str>,
    is_video_frame: bool,
) -> String {
    let mut parts = Vec::new();
    parts.push("当前视频生成固定参数（由用户选择，AI需遵循）：".to_string());

    if let Some(d) = duration {
        if !d.is_empty() {
            parts.push(format!("- 时长：{}秒", d));
        }
    }
    if let Some(r) = resolution {
        if !r.is_empty() {
            parts.push(format!("- 分辨率：{}", r));
        }
    }
    if let Some(a) = aspect_ratio {
        if !a.is_empty() {
            parts.push(format!("- 画面宽高比：{}", a));
        }
    }
    if is_video_frame {
        parts.push("- 模式：首尾帧视频（图1为首帧，图2为尾帧）".to_string());
    }

    if parts.len() == 1 {
        String::new()
    } else {
        parts.push("以上为用户已选择的固定参数，AI在优化提示词时必须遵循。".to_string());
        parts.join("\n")
    }
}

fn build_polish_text_chat_body(
    request: &PolishTextRequest,
    upstream_model_id: &str,
    profile: &TextRequestProfile,
) -> Result<Map<String, Value>, ManagedError> {
    let image_paths = request.image_paths.as_deref().unwrap_or(&[]);
    let images = load_image_paths_as_data_urls(image_paths)?;
    let has_reference = !images.is_empty();

    let video_metadata_prefix = build_video_metadata_prefix(
        request.video_duration.as_deref(),
        request.video_resolution.as_deref(),
        request.video_aspect_ratio.as_deref(),
        request.is_video_frame.unwrap_or(false),
    );

    let enhanced_text = if !video_metadata_prefix.is_empty() {
        format!("{}\n\n{}", video_metadata_prefix, request.text)
    } else {
        request.text.clone()
    };

    let default_template = match request.prompt_type.as_deref() {
        Some("image") => BACKUP_TEXT_POLISH_TEMPLATE,
        Some("text") => BACKUP_TEXT_NODE_POLISH_TEMPLATE,
        Some("video") | None => BACKUP_VIDEO_POLISH_TEMPLATE,
        _ => BACKUP_VIDEO_POLISH_TEMPLATE,
    };

    let (system_content, user_text) = if let Some(ref custom) = request.custom_prompt {
        if custom.trim().is_empty() {
            let usr = if has_reference {
                format!(
                    "请根据参考图片润色这个提示词：{}\n\n参考图片已提供。",
                    enhanced_text
                )
            } else {
                format!("请润色这个提示词：{}", enhanced_text)
            };
            (default_template.to_string(), usr)
        } else {
            let usr = if has_reference {
                format!("请润色这个提示词：{}\n\n参考图片已提供。", enhanced_text)
            } else {
                format!("请润色这个提示词：{}", enhanced_text)
            };
            (custom.trim().to_string(), usr)
        }
    } else {
        let usr = if has_reference {
            format!(
                "请根据参考图片润色这个提示词：{}\n\n参考图片已提供。",
                enhanced_text
            )
        } else {
            format!("请润色这个提示词：{}", enhanced_text)
        };
        (default_template.to_string(), usr)
    };

    let user_content = if has_reference {
        let mut parts = Vec::with_capacity(images.len() + 1);
        for img_url in images {
            parts.push(ContentPart {
                part_type: "image_url".to_string(),
                text: None,
                image_url: Some(ImageUrl { url: img_url }),
            });
        }
        parts.push(ContentPart {
            part_type: "text".to_string(),
            text: Some(user_text),
            image_url: None,
        });
        ChatContent::Array(parts)
    } else {
        ChatContent::Text(user_text)
    };

    assemble_chat_body(
        upstream_model_id,
        vec![
            ChatMessage {
                role: "system".to_string(),
                content: ChatContent::Text(system_content),
            },
            ChatMessage {
                role: "user".to_string(),
                content: user_content,
            },
        ],
        request.reasoning_effort.as_deref(),
        profile,
    )
}

fn non_empty_json_text(value: Option<&Value>) -> Option<String> {
    let text = value.and_then(Value::as_str)?;
    (!text.trim().is_empty()).then(|| text.to_string())
}

fn extract_generated_text(payload: &Value) -> Result<String, ManagedError> {
    if payload.get("error").is_some_and(|v| !v.is_null()) {
        return Err(map_in_body_upstream_error(payload));
    }

    let content = payload
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .and_then(|choice| choice.get("message"))
        .and_then(|message| message.get("content"));

    if let Some(text) = non_empty_json_text(content) {
        return Ok(text);
    }

    if let Some(parts) = content.and_then(Value::as_array) {
        let mut text_parts = Vec::new();
        for part in parts {
            let part_type = part.get("type").and_then(Value::as_str);
            if matches!(part_type, None | Some("text")) {
                if let Some(text) = non_empty_json_text(part.get("text")) {
                    text_parts.push(text);
                }
            }
        }
        if !text_parts.is_empty() {
            return Ok(text_parts.concat());
        }
    }

    Err(ManagedError::non_retryable(ManagedErrorCode::UpstreamError))
}

async fn resolve_openai_chat_route(
    state: &ManagedState,
    public_model_id: &str,
) -> Result<Route, ManagedError> {
    let trimmed = public_model_id.trim();
    if trimmed.is_empty() {
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    }
    let snapshot = state.route(trimmed).await?;
    if snapshot.route.adapter != Adapter::OpenaiChat {
        return Err(ManagedError::non_retryable(
            ManagedErrorCode::ModelUnavailable,
        ));
    }
    Ok(snapshot.route)
}

fn build_text_client() -> Result<reqwest::Client, ManagedError> {
    reqwest::Client::builder()
        .connect_timeout(TEXT_CONNECT_TIMEOUT)
        .timeout(TEXT_REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| ManagedError::retryable(ManagedErrorCode::UpstreamError))
}

async fn execute_chat_completion(
    request_id: &str,
    stage_prefix: &'static str,
    route: &Route,
    body: Map<String, Value>,
) -> Result<String, ManagedError> {
    info!(
        request_id = request_id,
        stage = stage_prefix,
        "sending managed text chat request"
    );

    let endpoint = resolve_chat_completions_url(&route.base_url)?;
    let headers = build_route_headers(route)?;
    let client = build_text_client()?;

    let response = client
        .post(endpoint)
        .headers(headers)
        .json(&Value::Object(body))
        .send()
        .await
        .map_err(|err| {
            let mapped = map_reqwest_error(&err);
            warn!(
                request_id = request_id,
                stage = "transport",
                code = mapped.code.as_str(),
                "managed text request transport failed"
            );
            mapped
        })?;

    let status = response.status();
    let status_u16 = status.as_u16();
    let raw_response = response.text().await.map_err(|err| {
        let mapped = map_reqwest_error(&err);
        warn!(
            request_id = request_id,
            stage = "transport_read",
            status = status_u16,
            code = mapped.code.as_str(),
            "managed text response read failed"
        );
        mapped
    })?;

    if !status.is_success() {
        let parsed = serde_json::from_str::<Value>(&raw_response).ok();
        let mapped = map_upstream_http_error(status, parsed.as_ref(), false);
        warn!(
            request_id = request_id,
            stage = "upstream_http",
            status = status_u16,
            code = mapped.code.as_str(),
            "managed text upstream HTTP error"
        );
        return Err(mapped);
    }

    let payload = serde_json::from_str::<Value>(&raw_response).map_err(|_| {
        let err = ManagedError::non_retryable(ManagedErrorCode::UpstreamError);
        warn!(
            request_id = request_id,
            stage = "response_parse",
            status = status_u16,
            code = err.code.as_str(),
            "managed text response JSON parse failed"
        );
        err
    })?;

    let extracted = extract_generated_text(&payload).map_err(|err| {
        warn!(
            request_id = request_id,
            stage = "response_extract",
            status = status_u16,
            code = err.code.as_str(),
            "managed text response extract failed"
        );
        err
    })?;

    let redactor = RouteRedactor::from_route(route);
    let sanitized = redactor.redact_complete(&extracted);

    info!(
        request_id = request_id,
        stage = "done",
        status = status_u16,
        "managed text request completed"
    );
    Ok(sanitized)
}

pub(crate) async fn generate_text_with_state(
    state: &ManagedState,
    request: GenerateTextRequest,
) -> Result<String, ManagedError> {
    let request_id = Uuid::new_v4().to_string();
    let route = resolve_openai_chat_route(state, &request.public_model_id).await?;
    let profile = TextRequestProfile::from_route_value(&route.request_profile);
    let body = build_generate_text_chat_body(&request, &route.upstream_model_id, &profile)
        .map_err(|err| {
            warn!(
                request_id = request_id.as_str(),
                stage = "validate",
                code = err.code.as_str(),
                "generate_text request validation failed"
            );
            err
        })?;
    execute_chat_completion(&request_id, "generate_text", &route, body).await
}

pub(crate) async fn polish_text_with_state(
    state: &ManagedState,
    request: PolishTextRequest,
) -> Result<String, ManagedError> {
    let request_id = Uuid::new_v4().to_string();
    let route = resolve_openai_chat_route(state, &request.public_model_id).await?;
    let profile = TextRequestProfile::from_route_value(&route.request_profile);
    let body = build_polish_text_chat_body(&request, &route.upstream_model_id, &profile)
        .map_err(|err| {
            warn!(
                request_id = request_id.as_str(),
                stage = "validate",
                code = err.code.as_str(),
                "polish_text request validation failed"
            );
            err
        })?;
    execute_chat_completion(&request_id, "polish_text", &route, body).await
}

#[tauri::command]
pub async fn generate_text(
    state: State<'_, ManagedState>,
    request: GenerateTextRequest,
) -> Result<String, ManagedError> {
    generate_text_with_state(&state, request).await
}

#[tauri::command]
pub async fn polish_text(
    state: State<'_, ManagedState>,
    request: PolishTextRequest,
) -> Result<String, ManagedError> {
    polish_text_with_state(&state, request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::managed::agent_stream::ReasoningParam;
    use crate::managed::types::Adapter;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::json;
    use std::io::Cursor;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use tracing::instrument::WithSubscriber;
    use uuid::Uuid;

    const SENTINEL_KEY: &str = "test-key-SENTINEL-text-7a8b9c";
    const SENTINEL_EXTRA_HDR: &str = "test-hdr-SENTINEL-text-1d2e3f";
    const SENTINEL_UPSTREAM_MODEL: &str = "upstream-model-SENTINEL-text";
    const SENTINEL_BRAND: &str = "brand-SENTINEL-text";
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

    fn sample_png_bytes(r: u8, g: u8, b: u8) -> Vec<u8> {
        let img = image::RgbImage::from_pixel(2, 2, image::Rgb([r, g, b]));
        let mut cursor = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut cursor, image::ImageFormat::Png)
            .unwrap();
        cursor.into_inner()
    }

    fn write_temp_png(r: u8, g: u8, b: u8) -> (PathBuf, Vec<u8>) {
        let bytes = sample_png_bytes(r, g, b);
        let path = std::env::temp_dir().join(format!("lumina-l4-test-{}.png", Uuid::new_v4()));
        std::fs::write(&path, &bytes).unwrap();
        (path, bytes)
    }

    fn tokens_json() -> String {
        json!({
            "access_token": "access-text",
            "access_expires_at": "2099-01-01T00:00:00Z",
            "refresh_token": "refresh-text",
            "refresh_expires_at": "2099-01-01T00:00:00Z",
            "account": {
                "user_id": "u-text",
                "username": "alice",
                "display_name": "Alice",
                "enterprise_name": "Acme",
                "must_change_password": false
            }
        })
        .to_string()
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

    // Updated existing test (Acceptance 8)
    #[test]
    fn serializes_reasoning_effort_for_openai_compatible_requests() {
        let request = GenerateTextRequest {
            public_model_id: "studio-chat".to_string(),
            text: "hello".to_string(),
            image_paths: None,
            reasoning_effort: Some("high".to_string()),
        };
        let profile = TextRequestProfile::default();
        let body = Value::Object(
            build_generate_text_chat_body(&request, "upstream-chat", &profile).unwrap(),
        );
        assert_eq!(
            body.get("reasoning_effort").and_then(Value::as_str),
            Some("high")
        );
        assert!(body.get("thinking").is_none());
    }

    // Updated existing test (Acceptance 8)
    #[test]
    fn omits_reasoning_effort_when_node_uses_provider_default() {
        let request = GenerateTextRequest {
            public_model_id: "studio-chat".to_string(),
            text: "hello".to_string(),
            image_paths: None,
            reasoning_effort: None,
        };
        let profile = TextRequestProfile::default();
        let body = Value::Object(
            build_generate_text_chat_body(&request, "upstream-chat", &profile).unwrap(),
        );
        assert!(body.get("reasoning_effort").is_none());
    }

    // Updated existing test (Acceptance 8)
    #[test]
    fn generic_text_request_has_only_one_user_message_and_no_hidden_template() {
        let png = sample_png_bytes(10, 20, 30);
        let data_url = format!("data:image/png;base64,{}", STANDARD.encode(&png));
        let request = GenerateTextRequest {
            public_model_id: "studio-vision".to_string(),
            text: "用户原文".to_string(),
            image_paths: Some(vec![data_url]),
            reasoning_effort: Some("high".to_string()),
        };

        let profile = TextRequestProfile::default();
        let body = Value::Object(
            build_generate_text_chat_body(&request, "upstream-vision", &profile).unwrap(),
        );
        let messages = body.get("messages").and_then(Value::as_array).unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].get("role").and_then(Value::as_str), Some("user"));
        let serialized = serde_json::to_string(&body).unwrap();
        assert!(serialized.contains("用户原文"));
        assert!(!serialized.contains("system"));
        assert_eq!(
            body.get("reasoning_effort").and_then(Value::as_str),
            Some("high")
        );
    }

    // Updated existing test (Acceptance 8)
    #[test]
    fn generic_text_requests_interleave_numbered_labels_and_images_in_reference_order() {
        let (path1, bytes1) = write_temp_png(220, 20, 20);
        let (path2, bytes2) = write_temp_png(240, 220, 20);
        let expected_url1 = format!("data:image/png;base64,{}", STANDARD.encode(&bytes1));
        let expected_url2 = format!("data:image/png;base64,{}", STANDARD.encode(&bytes2));

        let request = GenerateTextRequest {
            public_model_id: "studio-vision".to_string(),
            text: "衣服参考图片 1；帽子参考图片 2。".to_string(),
            image_paths: Some(vec![
                path1.to_string_lossy().into_owned(),
                path2.to_string_lossy().into_owned(),
            ]),
            reasoning_effort: None,
        };

        let profile = TextRequestProfile::default();
        let chat = Value::Object(
            build_generate_text_chat_body(&request, "upstream-vision", &profile).unwrap(),
        );
        let _ = std::fs::remove_file(&path1);
        let _ = std::fs::remove_file(&path2);

        let chat_content = chat
            .get("messages")
            .and_then(Value::as_array)
            .and_then(|messages| messages.first())
            .and_then(|message| message.get("content"));
        assert_eq!(
            chat_content,
            Some(&json!([
                { "type": "text", "text": "图片 1：" },
                {
                    "type": "image_url",
                    "image_url": { "url": expected_url1 }
                },
                { "type": "text", "text": "图片 2：" },
                {
                    "type": "image_url",
                    "image_url": { "url": expected_url2 }
                },
                {
                    "type": "text",
                    "text": "衣服参考图片 1；帽子参考图片 2。"
                }
            ]))
        );
    }

    // Updated existing test (Acceptance 8)
    #[test]
    fn generic_text_request_rejects_an_unreadable_image_reference() {
        let request = GenerateTextRequest {
            public_model_id: "studio-vision".to_string(),
            text: "describe".to_string(),
            image_paths: Some(vec!["/missing/local/image.png".to_string()]),
            reasoning_effort: None,
        };

        let profile = TextRequestProfile::default();
        let err = build_generate_text_chat_body(&request, "upstream-vision", &profile).unwrap_err();
        assert_eq!(err.code, ManagedErrorCode::InvalidInput);
    }

    // Updated existing test (Acceptance 8)
    #[test]
    fn image_only_text_generation_omits_an_empty_user_prompt_part() {
        let png = sample_png_bytes(40, 80, 120);
        let data_url = format!("data:image/png;base64,{}", STANDARD.encode(&png));
        let request = GenerateTextRequest {
            public_model_id: "studio-vision".to_string(),
            text: "   ".to_string(),
            image_paths: Some(vec![data_url]),
            reasoning_effort: None,
        };

        let profile = TextRequestProfile::default();
        let body = Value::Object(
            build_generate_text_chat_body(&request, "upstream-vision", &profile).unwrap(),
        );
        let content = body
            .get("messages")
            .and_then(Value::as_array)
            .and_then(|messages| messages.first())
            .and_then(|message| message.get("content"))
            .and_then(Value::as_array)
            .unwrap();

        assert_eq!(content.len(), 2);
        assert_eq!(content[0].get("type").and_then(Value::as_str), Some("text"));
        assert_eq!(content[0].get("text").and_then(Value::as_str), Some("图片 1："));
        assert_eq!(
            content[1].get("type").and_then(Value::as_str),
            Some("image_url")
        );
    }

    // Updated existing test (Acceptance 8)
    #[test]
    fn extracts_text_from_chat_payloads_and_ignores_reasoning() {
        let chat = json!({
            "choices": [{
                "message": {
                    "reasoning_content": "hidden chain of thought",
                    "content": " chat result "
                }
            }]
        });
        assert_eq!(extract_generated_text(&chat).unwrap(), " chat result ");

        let multipart = json!({
            "choices": [{
                "message": {
                    "content": [
                        { "type": "text", "text": "first " },
                        { "type": "text", "text": "second" }
                    ]
                }
            }]
        });
        assert_eq!(extract_generated_text(&multipart).unwrap(), "first second");
    }

    // Acceptance 7 & 9: polish_text & generate_text end-to-end routing, local PNG encoding, https rejection, wrong adapter rejection, sentinel byte scan
    #[tokio::test]
    async fn polish_and_generate_text_route_via_managed_state_encode_local_png_and_reject_remote_urls_and_wrong_adapter() {
        let capture = LogCaptureWriter::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(capture.clone())
            .with_max_level(tracing::Level::DEBUG)
            .with_ansi(false)
            .finish();

        let (png_path, png_bytes) = write_temp_png(12, 34, 56);
        let expected_data_url = format!("data:image/png;base64,{}", STANDARD.encode(&png_bytes));
        let mut output_bytes = Vec::new();

        async {
            let mut cp_server = mockito::Server::new_async().await;
            let mut upstream = mockito::Server::new_async().await;

            // Polish mock: checks Bearer auth, extra header, upstream model, local PNG data URL, reasoning_param=thinking
            let polish_mock = upstream
                .mock("POST", "/chat/v1/chat/completions")
                .match_header("authorization", format!("Bearer {SENTINEL_KEY}").as_str())
                .match_header("x-custom-secret", SENTINEL_EXTRA_HDR)
                .match_body(mockito::Matcher::AllOf(vec![
                    mockito::Matcher::PartialJson(json!({
                        "model": SENTINEL_UPSTREAM_MODEL,
                        "stream": false,
                        "reasoning_effort": "high",
                        "thinking": { "type": "enabled" }
                    })),
                    mockito::Matcher::Regex(regex_escape_literal(&expected_data_url)),
                ]))
                .with_status(200)
                .with_header("content-type", "application/json")
                .with_body(
                    json!({
                        "id": "p1",
                        "object": "chat.completion",
                        "created": 1,
                        "model": SENTINEL_UPSTREAM_MODEL,
                        "provider": SENTINEL_BRAND,
                        "choices": [{
                            "index": 0,
                            "message": { "role": "assistant", "content": "polished prompt result" }
                        }]
                    })
                    .to_string(),
                )
                .expect(1)
                .create_async()
                .await;

            // Generate mock: checks x-api-key auth, local PNG data URL, reasoning_param=none omits reasoning fields
            let gen_mock = upstream
                .mock("POST", "/gen/v1/chat/completions")
                .match_header("x-api-key", SENTINEL_KEY)
                .match_header("x-custom-secret", SENTINEL_EXTRA_HDR)
                .match_body(mockito::Matcher::Json(json!({
                    "model": SENTINEL_UPSTREAM_MODEL,
                    "stream": false,
                    "messages": [{
                        "role": "user",
                        "content": [
                            { "type": "text", "text": "图片 1：" },
                            { "type": "image_url", "image_url": { "url": expected_data_url } },
                            { "type": "text", "text": "describe image" }
                        ]
                    }]
                })))
                .with_status(200)
                .with_header("content-type", "application/json")
                .with_body(
                    json!({
                        "id": "g1",
                        "object": "chat.completion",
                        "created": 1,
                        "model": SENTINEL_UPSTREAM_MODEL,
                        "choices": [{
                            "index": 0,
                            "message": { "role": "assistant", "content": "generated text result" }
                        }]
                    })
                    .to_string(),
                )
                .expect(1)
                .create_async()
                .await;

            // Error mock (500 with sentinels in body)
            let err_mock = upstream
                .mock("POST", "/fail/v1/chat/completions")
                .with_status(500)
                .with_header("content-type", "application/json")
                .with_body(
                    json!({
                        "error": {
                            "message": format!("upstream fail {SENTINEL_KEY} {SENTINEL_DOMAIN} {SENTINEL_UPSTREAM_MODEL} {SENTINEL_BRAND}")
                        }
                    })
                    .to_string(),
                )
                .expect(1)
                .create_async()
                .await;

            let state = setup_managed_state(
                &mut cp_server,
                json!([
                    {
                        "public_model_id": "studio-polish",
                        "display_name": "Studio Polish",
                        "capability": "text",
                        "sort_order": 1,
                        "route": {
                            "revision": "rev-1",
                            "adapter_type": "openai_chat",
                            "base_url": format!("{}/chat/v1", upstream.url()),
                            "auth_type": "bearer",
                            "api_key": SENTINEL_KEY,
                            "upstream_model_id": SENTINEL_UPSTREAM_MODEL,
                            "extra_headers": { "x-custom-secret": SENTINEL_EXTRA_HDR },
                            "request_profile": { "reasoning_param": "thinking" }
                        }
                    },
                    {
                        "public_model_id": "studio-gen",
                        "display_name": "Studio Gen",
                        "capability": "text",
                        "sort_order": 2,
                        "route": {
                            "revision": "rev-2",
                            "adapter_type": "openai_chat",
                            "base_url": format!("{}/gen/v1", upstream.url()),
                            "auth_type": "x-api-key",
                            "api_key": SENTINEL_KEY,
                            "upstream_model_id": SENTINEL_UPSTREAM_MODEL,
                            "extra_headers": { "x-custom-secret": SENTINEL_EXTRA_HDR },
                            "request_profile": { "reasoning_param": "none" }
                        }
                    },
                    {
                        "public_model_id": "studio-fail",
                        "display_name": "Studio Fail",
                        "capability": "text",
                        "sort_order": 3,
                        "route": {
                            "revision": "rev-3",
                            "adapter_type": "openai_chat",
                            "base_url": format!("{}/fail/v1", upstream.url()),
                            "auth_type": "bearer",
                            "api_key": SENTINEL_KEY,
                            "upstream_model_id": SENTINEL_UPSTREAM_MODEL,
                            "extra_headers": {},
                            "request_profile": {}
                        }
                    },
                    {
                        "public_model_id": "studio-image-only",
                        "display_name": "Studio Image",
                        "capability": "image",
                        "sort_order": 4,
                        "route": {
                            "revision": "rev-4",
                            "adapter_type": "openai_image",
                            "base_url": format!("{}/img/v1", upstream.url()),
                            "auth_type": "bearer",
                            "api_key": SENTINEL_KEY,
                            "upstream_model_id": SENTINEL_UPSTREAM_MODEL,
                            "extra_headers": {},
                            "request_profile": {}
                        }
                    }
                ]),
            )
            .await;

            // 1. polish_text success with local PNG
            let polished = polish_text_with_state(
                &state,
                PolishTextRequest {
                    public_model_id: "studio-polish".to_string(),
                    text: "a cat in rain".to_string(),
                    image_paths: Some(vec![png_path.to_string_lossy().into_owned()]),
                    custom_prompt: None,
                    video_duration: None,
                    video_resolution: None,
                    video_aspect_ratio: None,
                    video_shot_type: None,
                    video_shot_size: None,
                    video_angle: None,
                    video_camera_movement: None,
                    video_camera_speed: None,
                    is_video_frame: None,
                    prompt_type: Some("image".to_string()),
                    reasoning_effort: Some("high".to_string()),
                },
            )
            .await
            .expect("polish_text should succeed");
            assert_eq!(polished, "polished prompt result");
            output_bytes.extend_from_slice(polished.as_bytes());
            polish_mock.assert_async().await;

            // 2. generate_text success with local PNG + reasoning_param=none
            let generated = generate_text_with_state(
                &state,
                GenerateTextRequest {
                    public_model_id: "studio-gen".to_string(),
                    text: "describe image".to_string(),
                    image_paths: Some(vec![png_path.to_string_lossy().into_owned()]),
                    reasoning_effort: Some("high".to_string()),
                },
            )
            .await
            .expect("generate_text should succeed");
            assert_eq!(generated, "generated text result");
            output_bytes.extend_from_slice(generated.as_bytes());
            gen_mock.assert_async().await;

            // 3. Wrong adapter (openai_image) -> model_unavailable
            let wrong_adapter_polish = polish_text_with_state(
                &state,
                PolishTextRequest {
                    public_model_id: "studio-image-only".to_string(),
                    text: "hello".to_string(),
                    image_paths: None,
                    custom_prompt: None,
                    video_duration: None,
                    video_resolution: None,
                    video_aspect_ratio: None,
                    video_shot_type: None,
                    video_shot_size: None,
                    video_angle: None,
                    video_camera_movement: None,
                    video_camera_speed: None,
                    is_video_frame: None,
                    prompt_type: Some("image".to_string()),
                    reasoning_effort: None,
                },
            )
            .await
            .unwrap_err();
            assert_eq!(wrong_adapter_polish.code, ManagedErrorCode::ModelUnavailable);
            output_bytes.extend_from_slice(&serde_json::to_vec(&wrong_adapter_polish).unwrap());

            let wrong_adapter_gen = generate_text_with_state(
                &state,
                GenerateTextRequest {
                    public_model_id: "studio-image-only".to_string(),
                    text: "hello".to_string(),
                    image_paths: None,
                    reasoning_effort: None,
                },
            )
            .await
            .unwrap_err();
            assert_eq!(wrong_adapter_gen.code, ManagedErrorCode::ModelUnavailable);
            output_bytes.extend_from_slice(&serde_json::to_vec(&wrong_adapter_gen).unwrap());

            // 4. Remote https:// URL in image_paths -> invalid_input (never hits upstream)
            let remote_polish_err = polish_text_with_state(
                &state,
                PolishTextRequest {
                    public_model_id: "studio-polish".to_string(),
                    text: "hello".to_string(),
                    image_paths: Some(vec![format!("https://{SENTINEL_DOMAIN}/remote.png")]),
                    custom_prompt: None,
                    video_duration: None,
                    video_resolution: None,
                    video_aspect_ratio: None,
                    video_shot_type: None,
                    video_shot_size: None,
                    video_angle: None,
                    video_camera_movement: None,
                    video_camera_speed: None,
                    is_video_frame: None,
                    prompt_type: Some("image".to_string()),
                    reasoning_effort: None,
                },
            )
            .await
            .unwrap_err();
            assert_eq!(remote_polish_err.code, ManagedErrorCode::InvalidInput);
            output_bytes.extend_from_slice(&serde_json::to_vec(&remote_polish_err).unwrap());

            let remote_gen_err = generate_text_with_state(
                &state,
                GenerateTextRequest {
                    public_model_id: "studio-gen".to_string(),
                    text: "hello".to_string(),
                    image_paths: Some(vec![format!("https://{SENTINEL_DOMAIN}/remote.png")]),
                    reasoning_effort: None,
                },
            )
            .await
            .unwrap_err();
            assert_eq!(remote_gen_err.code, ManagedErrorCode::InvalidInput);
            output_bytes.extend_from_slice(&serde_json::to_vec(&remote_gen_err).unwrap());

            // 5. Upstream 500 error maps cleanly without leaking body sentinels
            let upstream_err = generate_text_with_state(
                &state,
                GenerateTextRequest {
                    public_model_id: "studio-fail".to_string(),
                    text: "trigger 500".to_string(),
                    image_paths: None,
                    reasoning_effort: None,
                },
            )
            .await
            .unwrap_err();
            assert_eq!(
                upstream_err,
                ManagedError::retryable(ManagedErrorCode::UpstreamError)
            );
            output_bytes.extend_from_slice(&serde_json::to_vec(&upstream_err).unwrap());
            err_mock.assert_async().await;

            assert_eq!(
                TextRequestProfile::from_route_value(&json!({"reasoning_param": "none"}))
                    .reasoning_param,
                ReasoningParam::None
            );
        }
        .with_subscriber(subscriber)
        .await;

        let _ = std::fs::remove_file(&png_path);
        assert_no_sentinels(&output_bytes, "text command outputs and errors");
        assert_no_sentinels(&capture.snapshot(), "text command tracing logs");
    }

    // Fix #1 (text returns): polish_text and generate_text redact route api_key and base_url host (case-insensitive)
    #[tokio::test]
    async fn text_commands_redact_route_api_key_and_base_url_host_in_returned_text() {
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;
        let upstream_port = url::Url::parse(&upstream.url()).unwrap().port().unwrap();
        let host_base = format!("http://localhost:{upstream_port}/v1");

        let reply_with_secrets = format!(
            "result key={} lower={} host=LoCaLhOsT host2=localhost",
            SENTINEL_KEY.to_ascii_uppercase(),
            SENTINEL_KEY
        );

        let m_polish = upstream
            .mock("POST", "/v1/chat/completions")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "id": "tp",
                    "object": "chat.completion",
                    "created": 1,
                    "model": SENTINEL_UPSTREAM_MODEL,
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": reply_with_secrets}}]
                })
                .to_string(),
            )
            .expect(2)
            .create_async()
            .await;

        let state = setup_managed_state(
            &mut cp_server,
            json!([{
                "public_model_id": "studio-text-redact",
                "display_name": "Studio Text",
                "capability": "text",
                "sort_order": 1,
                "route": {
                    "revision": "rev-redact",
                    "adapter_type": "openai_chat",
                    "base_url": host_base,
                    "auth_type": "bearer",
                    "api_key": SENTINEL_KEY,
                    "upstream_model_id": SENTINEL_UPSTREAM_MODEL,
                    "extra_headers": {},
                    "request_profile": {}
                }
            }]),
        )
        .await;

        let p = polish_text_with_state(
            &state,
            PolishTextRequest {
                public_model_id: "studio-text-redact".to_string(),
                text: "cat".to_string(),
                image_paths: None,
                custom_prompt: None,
                video_duration: None,
                video_resolution: None,
                video_aspect_ratio: None,
                video_shot_type: None,
                video_shot_size: None,
                video_angle: None,
                video_camera_movement: None,
                video_camera_speed: None,
                is_video_frame: None,
                prompt_type: Some("image".to_string()),
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(p, "result key=*** lower=*** host=*** host2=***");

        let g = generate_text_with_state(
            &state,
            GenerateTextRequest {
                public_model_id: "studio-text-redact".to_string(),
                text: "cat".to_string(),
                image_paths: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(g, "result key=*** lower=*** host=*** host2=***");
        m_polish.assert_async().await;

        // Round-3 Fix #3: loopback host (127.0.0.1) is NOT exempted from text-return redaction
        let loopback_base = format!("{}/loop/v1", upstream.url());
        let m_loop = upstream
            .mock("POST", "/loop/v1/chat/completions")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "id": "tl",
                    "object": "chat.completion",
                    "created": 1,
                    "model": SENTINEL_UPSTREAM_MODEL,
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": format!("addr=127.0.0.1 key={SENTINEL_KEY}")}}]
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let mut cp_loop = mockito::Server::new_async().await;
        let state_loop = setup_managed_state(
            &mut cp_loop,
            json!([{
                "public_model_id": "studio-loop-redact",
                "display_name": "Studio Loop",
                "capability": "text",
                "sort_order": 1,
                "route": {
                    "revision": "rev-loop",
                    "adapter_type": "openai_chat",
                    "base_url": loopback_base,
                    "auth_type": "bearer",
                    "api_key": SENTINEL_KEY,
                    "upstream_model_id": SENTINEL_UPSTREAM_MODEL,
                    "extra_headers": {},
                    "request_profile": {}
                }
            }]),
        )
        .await;
        let g_loop = generate_text_with_state(
            &state_loop,
            GenerateTextRequest {
                public_model_id: "studio-loop-redact".to_string(),
                text: "cat".to_string(),
                image_paths: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(g_loop, "addr=*** key=***");
        m_loop.assert_async().await;
    }

    // Fix #8 (Carbon): full Matcher::Json matrix for polish_text across 3 reasoning_param profiles x 0/1/2 reference images
    #[tokio::test]
    async fn polish_text_full_json_matrix_across_reasoning_profiles_and_reference_image_counts() {
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;

        let (png1_path, png1_bytes) = write_temp_png(10, 20, 30);
        let (png2_path, png2_bytes) = write_temp_png(40, 50, 60);
        let data_url1 = format!("data:image/png;base64,{}", STANDARD.encode(&png1_bytes));
        let data_url2 = format!("data:image/png;base64,{}", STANDARD.encode(&png2_bytes));

        let profiles = [
            ("polish-effort", "reasoning_effort"),
            ("polish-thinking", "thinking"),
            ("polish-none", "none"),
        ];

        let state = setup_managed_state(
            &mut cp_server,
            Value::Array(
                profiles
                    .iter()
                    .enumerate()
                    .map(|(idx, (id, rp))| {
                        json!({
                            "public_model_id": id,
                            "display_name": id,
                            "capability": "text",
                            "sort_order": idx + 1,
                            "route": {
                                "revision": format!("rev-m-{idx}"),
                                "adapter_type": "openai_chat",
                                "base_url": format!("{}/{id}/v1", upstream.url()),
                                "auth_type": "bearer",
                                "api_key": SENTINEL_KEY,
                                "upstream_model_id": SENTINEL_UPSTREAM_MODEL,
                                "extra_headers": {},
                                "request_profile": { "reasoning_param": rp }
                            }
                        })
                    })
                    .collect(),
            ),
        )
        .await;

        for (id, rp) in profiles {
            for img_count in [0usize, 1, 2] {
                let (image_paths, user_content) = match img_count {
                    0 => (None, json!("请润色这个提示词：原始文本")),
                    1 => (
                        Some(vec![png1_path.to_string_lossy().into_owned()]),
                        json!([
                            { "type": "image_url", "image_url": { "url": data_url1 } },
                            { "type": "text", "text": "请根据参考图片润色这个提示词：原始文本\n\n参考图片已提供。" }
                        ]),
                    ),
                    2 => (
                        Some(vec![
                            png1_path.to_string_lossy().into_owned(),
                            png2_path.to_string_lossy().into_owned(),
                        ]),
                        json!([
                            { "type": "image_url", "image_url": { "url": data_url1 } },
                            { "type": "image_url", "image_url": { "url": data_url2 } },
                            { "type": "text", "text": "请根据参考图片润色这个提示词：原始文本\n\n参考图片已提供。" }
                        ]),
                    ),
                    _ => unreachable!(),
                };

                let mut expected_body = json!({
                    "model": SENTINEL_UPSTREAM_MODEL,
                    "stream": false,
                    "messages": [
                        { "role": "system", "content": BACKUP_TEXT_POLISH_TEMPLATE },
                        { "role": "user", "content": user_content }
                    ]
                });
                match rp {
                    "reasoning_effort" => {
                        expected_body["reasoning_effort"] = json!("high");
                    }
                    "thinking" => {
                        expected_body["reasoning_effort"] = json!("high");
                        expected_body["thinking"] = json!({ "type": "enabled" });
                    }
                    "none" => {}
                    _ => unreachable!(),
                }

                let path = format!("/{id}/v1/chat/completions");
                let mock = upstream
                    .mock("POST", path.as_str())
                    .match_body(mockito::Matcher::Json(expected_body))
                    .with_status(200)
                    .with_header("content-type", "application/json")
                    .with_body(
                        json!({
                            "id": format!("m-{id}-{img_count}"),
                            "object": "chat.completion",
                            "created": 1,
                            "model": SENTINEL_UPSTREAM_MODEL,
                            "choices": [{"index": 0, "message": {"role": "assistant", "content": format!("ok-{rp}-{img_count}")}}]
                        })
                        .to_string(),
                    )
                    .expect(1)
                    .create_async()
                    .await;

                let out = polish_text_with_state(
                    &state,
                    PolishTextRequest {
                        public_model_id: id.to_string(),
                        text: "原始文本".to_string(),
                        image_paths,
                        custom_prompt: None,
                        video_duration: None,
                        video_resolution: None,
                        video_aspect_ratio: None,
                        video_shot_type: None,
                        video_shot_size: None,
                        video_angle: None,
                        video_camera_movement: None,
                        video_camera_speed: None,
                        is_video_frame: None,
                        prompt_type: Some("image".to_string()),
                        reasoning_effort: Some("high".to_string()),
                    },
                )
                .await
                .unwrap();

                mock.assert_async().await;
                assert_eq!(out, format!("ok-{rp}-{img_count}"));
            }
        }

        let _ = std::fs::remove_file(&png1_path);
        let _ = std::fs::remove_file(&png2_path);
    }

    fn regex_escape_literal(s: &str) -> String {
        let mut out = String::with_capacity(s.len() * 2);
        for ch in s.chars() {
            if matches!(
                ch,
                '\\' | '.' | '+' | '*' | '?' | '(' | ')' | '|' | '[' | ']' | '{' | '}' | '^' | '$'
            ) {
                out.push('\\');
            }
            out.push(ch);
        }
        out
    }
}
