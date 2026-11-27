use serde_json::Value;
use tracing::info;

fn resolve_chat_completions_endpoint(base_url: &str) -> Result<String, String> {
    let normalized = base_url.trim();
    if normalized.is_empty() {
        return Err("请填写 Base URL".to_string());
    }

    let mut url = reqwest::Url::parse(normalized)
        .map_err(|error| format!("Base URL 无效: {error}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Base URL 仅支持 HTTP(S)".to_string());
    }

    let base_path = url.path().trim_end_matches('/');
    let endpoint_path = if base_path.ends_with("/chat/completions") {
        base_path.to_string()
    } else if base_path.ends_with("/api/coding") {
        format!("{base_path}/v3/chat/completions")
    } else if base_path.is_empty() {
        "/v1/chat/completions".to_string()
    } else {
        format!("{base_path}/chat/completions")
    };

    url.set_path(&endpoint_path);
    Ok(url.to_string())
}

#[derive(Debug, serde::Deserialize)]
pub struct PolishTextRequest {
    pub text: String,
    pub model: String,
    pub api_key: String,
    pub base_url: String,
    pub reference_images: Option<Vec<String>>,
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
    pub text: String,
    pub model: String,
    pub api_key: String,
    pub base_url: String,
    #[serde(default)]
    pub reference_images: Option<Vec<String>>,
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

#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct ChatMessage {
    role: String,
    content: ChatContent,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
enum ChatContent {
    Text(String),
    Array(Vec<ContentPart>),
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct ContentPart {
    #[serde(rename = "type")]
    part_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_url: Option<ImageUrl>,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct ImageUrl {
    url: String,
}

#[derive(Debug, serde::Serialize)]
struct ChatRequest {
    model: String,
    messages: Vec<ChatMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stream: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<String>,
}

// Responses API 格式 - 用于图片输入
#[derive(Debug, serde::Serialize)]
struct ResponsesInputContent {
    #[serde(rename = "type")]
    part_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
}

#[derive(Debug, serde::Serialize)]
struct ResponsesInput {
    role: String,
    content: Vec<ResponsesInputContent>,
}

#[derive(Debug, serde::Serialize)]
struct ResponsesRequest {
    model: String,
    input: Vec<ResponsesInput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning: Option<ResponsesReasoning>,
}

#[derive(Debug, serde::Serialize)]
struct ResponsesReasoning {
    effort: String,
}

#[derive(Debug, serde::Deserialize)]
struct ResponsesResponse {
    output: Option<ResponsesOutput>,
}

#[derive(Debug, serde::Deserialize)]
struct ResponsesOutput {
    choices: Option<Vec<ResponsesChoice>>,
}

#[derive(Debug, serde::Deserialize)]
struct ResponsesChoice {
    message: Option<ResponsesMessage>,
}

#[derive(Debug, serde::Deserialize)]
struct ResponsesMessage {
    content: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
struct ChatResponse {
    choices: Option<Vec<Choice>>,
}

#[derive(Debug, serde::Deserialize)]
struct Choice {
    message: Option<ResponseMessage>,
}

#[derive(Debug, serde::Deserialize)]
struct ResponseMessage {
    content: Option<String>,
}

fn validate_generate_text_request(request: &GenerateTextRequest) -> Result<(), String> {
    if request.model.trim().is_empty() {
        return Err("请选择文本模型".to_string());
    }
    if request.api_key.trim().is_empty() {
        return Err("请先配置 API 密钥".to_string());
    }
    if request.text.trim().is_empty()
        && request.reference_images.as_ref().map_or(true, Vec::is_empty)
    {
        return Err("请输入文本或连接图片".to_string());
    }
    Ok(())
}

fn validate_text_reference_image(image_url: &str) -> Result<(), String> {
    if image_url.starts_with("http://")
        || image_url.starts_with("https://")
        || image_url.starts_with("data:image/")
    {
        return Ok(());
    }
    Err("参考图片无法读取，请重新连接或上传图片".to_string())
}

fn reference_image_label(index: usize) -> String {
    format!("图片 {}：", index + 1)
}

fn build_generate_text_chat_request(request: &GenerateTextRequest) -> Result<ChatRequest, String> {
    validate_generate_text_request(request)?;
    let images = request.reference_images.as_deref().unwrap_or(&[]);
    for image_url in images {
        validate_text_reference_image(image_url)?;
    }

    let content = if images.is_empty() {
        ChatContent::Text(request.text.clone())
    } else {
        let mut parts = Vec::with_capacity(images.len() * 2 + 1);
        for (index, image_url) in images.iter().enumerate() {
            parts.push(ContentPart {
                part_type: "text".to_string(),
                text: Some(reference_image_label(index)),
                image_url: None,
            });
            parts.push(ContentPart {
                part_type: "image_url".to_string(),
                text: None,
                image_url: Some(ImageUrl {
                    url: image_url.clone(),
                }),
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

    Ok(ChatRequest {
        model: request.model.clone(),
        messages: vec![ChatMessage {
            role: "user".to_string(),
            content,
        }],
        stream: Some(false),
        reasoning_effort: request.reasoning_effort.clone(),
    })
}

fn build_generate_text_responses_request(
    request: &GenerateTextRequest,
) -> Result<ResponsesRequest, String> {
    validate_generate_text_request(request)?;
    let images = request.reference_images.as_deref().unwrap_or(&[]);
    let mut content = Vec::with_capacity(images.len() * 2 + 1);
    for (index, image_url) in images.iter().enumerate() {
        validate_text_reference_image(image_url)?;
        content.push(ResponsesInputContent {
            part_type: "input_text".to_string(),
            image_url: None,
            text: Some(reference_image_label(index)),
        });
        content.push(ResponsesInputContent {
            part_type: "input_image".to_string(),
            image_url: Some(image_url.clone()),
            text: None,
        });
    }
    if !request.text.trim().is_empty() {
        content.push(ResponsesInputContent {
            part_type: "input_text".to_string(),
            image_url: None,
            text: Some(request.text.clone()),
        });
    }

    Ok(ResponsesRequest {
        model: request.model.clone(),
        input: vec![ResponsesInput {
            role: "user".to_string(),
            content,
        }],
        reasoning: request
            .reasoning_effort
            .clone()
            .map(|effort| ResponsesReasoning { effort }),
    })
}

fn non_empty_json_text(value: Option<&Value>) -> Option<String> {
    let text = value.and_then(Value::as_str)?;
    (!text.trim().is_empty()).then(|| text.to_string())
}

fn extract_generated_text(payload: &Value) -> Result<String, String> {
    if let Some(text) = non_empty_json_text(payload.get("output_text")) {
        return Ok(text);
    }
    if let Some(text) = non_empty_json_text(
        payload
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|choices| choices.first())
            .and_then(|choice| choice.get("message"))
            .and_then(|message| message.get("content")),
    ) {
        return Ok(text);
    }

    if let Some(output) = payload.get("output") {
        if let Some(text) = non_empty_json_text(
            output
                .get("choices")
                .and_then(Value::as_array)
                .and_then(|choices| choices.first())
                .and_then(|choice| choice.get("message"))
                .and_then(|message| message.get("content")),
        ) {
            return Ok(text);
        }

        if let Some(items) = output.as_array() {
            let mut text_parts = Vec::new();
            for item in items {
                let item_type = item.get("type").and_then(Value::as_str);
                if matches!(item_type, None | Some("output_text")) {
                    if let Some(text) = non_empty_json_text(item.get("text")) {
                        text_parts.push(text);
                        continue;
                    }
                }
                if let Some(parts) = item.get("content").and_then(Value::as_array) {
                    for part in parts {
                        let part_type = part.get("type").and_then(Value::as_str);
                        if matches!(part_type, None | Some("output_text")) {
                            if let Some(text) = non_empty_json_text(part.get("text")) {
                                text_parts.push(text);
                            }
                        }
                    }
                }
            }
            if !text_parts.is_empty() {
                return Ok(text_parts.concat());
            }
        }
    }

    Err("API 返回内容为空".to_string())
}

fn resolve_responses_endpoint(base_url: &str) -> Result<String, String> {
    let normalized = base_url.trim();
    if normalized.is_empty() {
        return Err("请填写 Base URL".to_string());
    }
    let mut url = reqwest::Url::parse(normalized)
        .map_err(|error| format!("Base URL 无效: {error}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Base URL 仅支持 HTTP(S)".to_string());
    }
    let base_path = url.path().trim_end_matches('/');
    let endpoint_path = if base_path.ends_with("/responses") {
        base_path.to_string()
    } else if base_path.is_empty() {
        "/v1/responses".to_string()
    } else {
        format!("{base_path}/responses")
    };
    url.set_path(&endpoint_path);
    Ok(url.to_string())
}

fn text_api_error(status: reqwest::StatusCode, raw_response: &str) -> String {
    let summary = if status.is_server_error() {
        "服务器内部错误，请稍后重试"
    } else if status.as_u16() == 401 {
        "API 密钥无效或已过期"
    } else if status.as_u16() == 403 {
        "API 访问被拒绝，请检查密钥权限"
    } else if status.as_u16() == 429 {
        "请求过于频繁，请稍后重试"
    } else {
        "请求参数有误"
    };
    format!("API 调用失败 [{}]: {} | 错误详情: {}", status, summary, raw_response)
}

#[tauri::command]
pub async fn generate_text(request: GenerateTextRequest) -> Result<String, String> {
    info!(
        "Generating text with model: {}, base_url: {}, reference_images: {}",
        request.model,
        request.base_url,
        request.reference_images.as_ref().map_or(0, Vec::len)
    );

    let client = reqwest::Client::new();
    let use_responses_api =
        request.base_url.contains("/api/v3") && !request.base_url.contains("/coding");
    let response = if use_responses_api {
        let endpoint = resolve_responses_endpoint(&request.base_url)?;
        let body = build_generate_text_responses_request(&request)?;
        client
            .post(endpoint)
            .bearer_auth(&request.api_key)
            .json(&body)
            .send()
            .await
    } else {
        let endpoint = resolve_chat_completions_endpoint(&request.base_url)?;
        let body = build_generate_text_chat_request(&request)?;
        client
            .post(endpoint)
            .bearer_auth(&request.api_key)
            .json(&body)
            .send()
            .await
    }
    .map_err(|error| format!("网络请求失败，请检查网络连接: {error}"))?;

    let status = response.status();
    let raw_response = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(text_api_error(status, &raw_response));
    }
    let payload = serde_json::from_str::<Value>(&raw_response)
        .map_err(|error| format!("响应格式解析失败: {error}"))?;
    extract_generated_text(&payload)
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
    // 添加首尾帧模式说明
    if is_video_frame {
        parts.push("- 模式：首尾帧视频（图1为首帧，图2为尾帧）".to_string());
    }

    if parts.len() == 1 {
        // 只有标题，没有实际参数
        String::new()
    } else {
        parts.push("以上为用户已选择的固定参数，AI在优化提示词时必须遵循。".to_string());
        parts.join("\n")
    }
}

#[tauri::command]
pub async fn polish_text(request: PolishTextRequest) -> Result<String, String> {
    info!("Polishing text with model: {}, base_url: {}", request.model, request.base_url);

    let model = request.model.clone();
    let has_reference = request.reference_images.as_ref().map(|r| !r.is_empty()).unwrap_or(false);

    let client = reqwest::Client::new();

    // 判断使用 Responses API 还是 Chat API
    // Responses API 使用 /api/v3 基础路径，Chat API 使用 /api/coding
    let is_responses_api = request.base_url.contains("/api/v3") && !request.base_url.contains("/coding");

    // 构建视频元信息前缀
    let video_metadata_prefix = build_video_metadata_prefix(
        request.video_duration.as_deref(),
        request.video_resolution.as_deref(),
        request.video_aspect_ratio.as_deref(),
        request.is_video_frame.unwrap_or(false),
    );

    if is_responses_api {
        // 使用 Responses API 格式
        let endpoint = format!("{}/responses", request.base_url.trim_end_matches('/'));
        info!("[PolishText] using Responses API format, endpoint: {}", endpoint);

        // 如果有视频元信息，构建增强版提示词
        let enhanced_text = if !video_metadata_prefix.is_empty() {
            format!("{}\n\n{}", video_metadata_prefix, request.text)
        } else {
            request.text.clone()
        };

        // 构建用户提示词 - 根据 prompt_type 选择默认模板
        let default_template = match request.prompt_type.as_deref() {
            Some("image") => BACKUP_TEXT_POLISH_TEMPLATE,
            Some("text") => BACKUP_TEXT_NODE_POLISH_TEMPLATE,
            Some("video") | None => BACKUP_VIDEO_POLISH_TEMPLATE,
            _ => BACKUP_VIDEO_POLISH_TEMPLATE,
        };

        let user_text = if let Some(ref custom) = request.custom_prompt {
            if custom.trim().is_empty() {
                // 使用默认模板
                if has_reference {
                    format!("{}\n\n请根据参考图片润色这个提示词：{}\n\n参考图片已提供。", default_template, enhanced_text)
                } else {
                    format!("{}\n\n请润色这个提示词：{}", default_template, enhanced_text)
                }
            } else {
                // 使用用户自定义模板
                if has_reference {
                    format!("{}\n\n请润色这个提示词：{}\n\n参考图片已提供。", custom, enhanced_text)
                } else {
                    format!("{}\n\n请润色这个提示词：{}", custom, enhanced_text)
                }
            }
        } else {
            // 使用默认模板
            if has_reference {
                format!("{}\n\n请根据参考图片润色这个提示词：{}\n\n参考图片已提供。", default_template, enhanced_text)
            } else {
                format!("{}\n\n请润色这个提示词：{}", default_template, enhanced_text)
            }
        };

        // 构建 Responses API 格式的 input
        let mut content_parts = Vec::new();

        // 添加参考图片
        if has_reference {
            for img_url in request.reference_images.as_ref().unwrap_or(&vec![]).iter() {
                content_parts.push(ResponsesInputContent {
                    part_type: "input_image".to_string(),
                    image_url: Some(img_url.clone()),
                    text: None,
                });
            }
        }

        // 添加文本
        content_parts.push(ResponsesInputContent {
            part_type: "input_text".to_string(),
            image_url: None,
            text: Some(user_text),
        });

        let body = ResponsesRequest {
            model: model.clone(),
            input: vec![ResponsesInput {
                role: "user".to_string(),
                content: content_parts,
            }],
            reasoning: request.reasoning_effort.clone().map(|effort| ResponsesReasoning { effort }),
        };

        info!("[PolishText] calling Responses API endpoint: {}", endpoint);

        let response = client
            .post(&endpoint)
            .header("Authorization", format!("Bearer {}", request.api_key))
            .header("Content-Type", "application/json")
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("网络请求失败，请检查网络连接: {}", e))?;

        let status = response.status();
        let raw_response = response.text().await.unwrap_or_default();

        if !status.is_success() {
            let error_detail = if status.as_u16() >= 500 {
                "服务器内部错误，请稍后重试"
            } else if status.as_u16() == 401 {
                "API密钥无效或已过期"
            } else if status.as_u16() == 403 {
                "API访问被拒绝，请检查密钥权限"
            } else if status.as_u16() == 429 {
                "请求过于频繁，请稍后重试"
            } else {
                "请求参数有误"
            };
            return Err(format!("API调用失败 [{}]: {} | 错误详情: {}", status, error_detail, raw_response));
        }

        let resp: ResponsesResponse = serde_json::from_str(&raw_response)
            .map_err(|e| format!("响应格式解析失败: {}", e))?;

        if let Some(output) = resp.output {
            if let Some(choices) = output.choices {
                if let Some(choice) = choices.first() {
                    if let Some(msg) = &choice.message {
                        if let Some(content) = &msg.content {
                            return Ok(content.clone());
                        }
                    }
                }
            }

            return Err("API返回内容为空".to_string());
        } else {
            return Err("API返回内容为空".to_string());
        }
    } else {
        // 使用 Chat API 格式（OpenAI兼容）
        let endpoint = resolve_chat_completions_endpoint(&request.base_url)?;

        info!("[PolishText] using Chat API format, endpoint: {}", endpoint);

        // 如果有视频元信息，构建增强版提示词
        let enhanced_text = if !video_metadata_prefix.is_empty() {
            format!("{}\n\n{}", video_metadata_prefix, request.text)
        } else {
            request.text.clone()
        };

        // 构建消息
        let mut messages = Vec::new();

        // 如果有自定义提示词模板，使用它；否则根据 prompt_type 选择默认模板
        let default_template = match request.prompt_type.as_deref() {
            Some("image") => BACKUP_TEXT_POLISH_TEMPLATE,
            Some("text") => BACKUP_TEXT_NODE_POLISH_TEMPLATE,
            Some("video") | None => BACKUP_VIDEO_POLISH_TEMPLATE, // 默认用视频模板
            _ => BACKUP_VIDEO_POLISH_TEMPLATE,
        };

        let (system_content, user_text) = if let Some(ref custom) = request.custom_prompt {
            if custom.trim().is_empty() {
                // 空模板，使用默认模板
                let usr_default = if has_reference {
                    format!("请根据参考图片润色这个提示词：{}\n\n参考图片已提供。", enhanced_text)
                } else {
                    format!("请润色这个提示词：{}", enhanced_text)
                };
                (default_template.to_string(), usr_default)
            } else {
                // 使用自定义模板
                let sys = custom.trim();
                let usr = if has_reference {
                    format!("请润色这个提示词：{}\n\n参考图片已提供。", enhanced_text)
                } else {
                    format!("请润色这个提示词：{}", enhanced_text)
                };
                (sys.to_string(), usr)
            }
        } else {
            // 使用默认模板
            let usr_content = if has_reference {
                format!("请根据参考图片润色这个提示词：{}\n\n参考图片已提供。", enhanced_text)
            } else {
                format!("请润色这个提示词：{}", enhanced_text)
            };
            (default_template.to_string(), usr_content)
        };

        messages.push(ChatMessage {
            role: "system".to_string(),
            content: ChatContent::Text(system_content),
        });

    // 构建用户消息
    let user_content = if has_reference {
        let mut parts = Vec::new();

        // 添加参考图片 - 支持 http/https URL 和 data:image base64
        let mut valid_image_count = 0;
        for img_url in request.reference_images.as_ref().unwrap_or(&vec![]).iter() {
            if img_url.starts_with("http://") || img_url.starts_with("https://") || img_url.starts_with("data:") {
                parts.push(ContentPart {
                    part_type: "image_url".to_string(),
                    text: None,
                    image_url: Some(ImageUrl { url: img_url.clone() }),
                });
                valid_image_count += 1;
            }
        }
        info!("[PolishText] valid images added: {}", valid_image_count);

        let text_part = user_text;
        parts.push(ContentPart {
            part_type: "text".to_string(),
            text: Some(text_part),
            image_url: None,
        });

        ChatContent::Array(parts)
    } else {
        ChatContent::Text(user_text)
    };

    messages.push(ChatMessage {
        role: "user".to_string(),
        content: user_content,
    });

    let body = ChatRequest {
        model: model.clone(),
        messages,
        stream: Some(false),
        reasoning_effort: request.reasoning_effort.clone(),
    };

    let response = client
        .post(&endpoint)
        .header("Authorization", format!("Bearer {}", request.api_key))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("网络请求失败，请检查网络连接: {}", e))?;

    let status = response.status();
    let raw_response = response.text().await.unwrap_or_default();

    if !status.is_success() {
        let error_detail = if status.as_u16() >= 500 {
            "服务器内部错误，请稍后重试"
        } else if status.as_u16() == 401 {
            "API密钥无效或已过期"
        } else if status.as_u16() == 403 {
            "API访问被拒绝，请检查密钥权限"
        } else if status.as_u16() == 429 {
            "请求过于频繁，请稍后重试"
        } else {
            "请求参数有误"
        };
        return Err(format!("API调用失败 [{}]: {} | 错误详情: {}", status, error_detail, raw_response));
    }

    let resp: ChatResponse = serde_json::from_str(&raw_response)
        .map_err(|e| format!("响应格式解析失败: {}", e))?;

    if let Some(choices) = resp.choices {
        if let Some(choice) = choices.first() {
            if let Some(msg) = &choice.message {
                if let Some(content) = &msg.content {
                    return Ok(content.clone());
                }
            }
        }

        return Err("API返回内容为空".to_string());
        } else {
            return Err("API返回内容为空".to_string());
        }
    }
}

#[tauri::command]
pub async fn test_text_api(
    request: PolishTextRequest,
) -> Result<String, String> {
    info!("Testing text API with model: {}, base_url: {}", request.model, request.base_url);

    let model = request.model.clone();
    let client = reqwest::Client::new();

    let endpoint = resolve_chat_completions_endpoint(&request.base_url)?;

    let messages = vec![
        ChatMessage {
            role: "user".to_string(),
            content: ChatContent::Text("你是什么模型？请简单介绍一下你自己。".to_string()),
        },
    ];

    let body = ChatRequest {
        model: model.clone(),
        messages,
        stream: Some(false),
        reasoning_effort: request.reasoning_effort.clone(),
    };

    let response = client
        .post(&endpoint)
        .header("Authorization", format!("Bearer {}", request.api_key))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("网络请求失败，请检查网络连接: {}", e))?;

    let status = response.status();
    let raw_response = response.text().await.unwrap_or_default();

    if !status.is_success() {
        let error_detail = if status.as_u16() >= 500 {
            "服务器内部错误，请稍后重试"
        } else if status.as_u16() == 401 {
            "API密钥无效或已过期"
        } else if status.as_u16() == 403 {
            "API访问被拒绝，请检查密钥权限"
        } else if status.as_u16() == 429 {
            "请求过于频繁，请稍后重试"
        } else {
            "请求参数有误"
        };
        return Err(format!("API调用失败 [{}]: {} | 错误详情: {}", status, error_detail, raw_response));
    }

    let resp: ChatResponse = serde_json::from_str(&raw_response)
        .map_err(|e| format!("响应格式解析失败: {}", e))?;

    if let Some(choices) = resp.choices {
        if let Some(choice) = choices.first() {
            if let Some(msg) = &choice.message {
                if let Some(content) = &msg.content {
                    return Ok(format!("API连接成功！测试回复: {}", content));
                }
            }
        }
    }

    Err("API返回内容为空".to_string())
}

#[cfg(test)]
mod text_api_endpoint_tests {
    use serde_json::Value;

    use super::{
        build_generate_text_chat_request, build_generate_text_responses_request,
        extract_generated_text, resolve_chat_completions_endpoint, ChatContent, ChatMessage,
        ChatRequest, GenerateTextRequest, ResponsesReasoning, ResponsesRequest,
    };

    #[test]
    fn resolves_standard_openai_versioned_base_url() {
        assert_eq!(
            resolve_chat_completions_endpoint("https://gateway.example/v1").unwrap(),
            "https://gateway.example/v1/chat/completions"
        );
    }

    #[test]
    fn accepts_full_chat_completions_endpoint() {
        assert_eq!(
            resolve_chat_completions_endpoint(
                "https://gateway.example/openai/v1/chat/completions/"
            )
            .unwrap(),
            "https://gateway.example/openai/v1/chat/completions"
        );
    }

    #[test]
    fn adds_openai_v1_path_to_origin_only_url() {
        assert_eq!(
            resolve_chat_completions_endpoint("https://gateway.example").unwrap(),
            "https://gateway.example/v1/chat/completions"
        );
    }

    #[test]
    fn preserves_volc_coding_plan_chat_path() {
        assert_eq!(
            resolve_chat_completions_endpoint(
                "https://ark.cn-beijing.volces.com/api/coding"
            )
            .unwrap(),
            "https://ark.cn-beijing.volces.com/api/coding/v3/chat/completions"
        );
    }

    #[test]
    fn rejects_empty_base_url() {
        assert_eq!(
            resolve_chat_completions_endpoint("  ").unwrap_err(),
            "请填写 Base URL"
        );
    }

    #[test]
    fn serializes_reasoning_effort_for_openai_compatible_requests() {
        let chat = serde_json::to_value(ChatRequest {
            model: "test-model".to_string(),
            messages: vec![ChatMessage {
                role: "user".to_string(),
                content: ChatContent::Text("hello".to_string()),
            }],
            stream: Some(false),
            reasoning_effort: Some("high".to_string()),
        })
        .unwrap();
        assert_eq!(chat.get("reasoning_effort").and_then(Value::as_str), Some("high"));

        let responses = serde_json::to_value(ResponsesRequest {
            model: "test-model".to_string(),
            input: Vec::new(),
            reasoning: Some(ResponsesReasoning {
                effort: "high".to_string(),
            }),
        })
        .unwrap();
        assert_eq!(
            responses
                .get("reasoning")
                .and_then(|reasoning| reasoning.get("effort"))
                .and_then(Value::as_str),
            Some("high")
        );
    }

    #[test]
    fn omits_reasoning_effort_when_node_uses_provider_default() {
        let chat = serde_json::to_value(ChatRequest {
            model: "test-model".to_string(),
            messages: Vec::new(),
            stream: Some(false),
            reasoning_effort: None,
        })
        .unwrap();
        assert!(chat.get("reasoning_effort").is_none());
    }

    #[test]
    fn generic_text_request_has_only_one_user_message_and_no_hidden_template() {
        let request = GenerateTextRequest {
            text: "用户原文".to_string(),
            model: "vision-model".to_string(),
            api_key: "secret".to_string(),
            base_url: "https://gateway.example/v1".to_string(),
            reference_images: Some(vec!["data:image/png;base64,AAAA".to_string()]),
            reasoning_effort: Some("high".to_string()),
        };

        let body = serde_json::to_value(build_generate_text_chat_request(&request).unwrap()).unwrap();
        let messages = body.get("messages").and_then(Value::as_array).unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].get("role").and_then(Value::as_str), Some("user"));
        let serialized = serde_json::to_string(&body).unwrap();
        assert!(serialized.contains("用户原文"));
        assert!(!serialized.contains("system"));
        assert_eq!(body.get("reasoning_effort").and_then(Value::as_str), Some("high"));
    }

    #[test]
    fn generic_text_requests_interleave_numbered_labels_and_images_in_reference_order() {
        let request = GenerateTextRequest {
            text: "衣服参考图片 1；帽子参考图片 2。".to_string(),
            model: "vision-model".to_string(),
            api_key: "secret".to_string(),
            base_url: "https://gateway.example/v1".to_string(),
            reference_images: Some(vec![
                "https://images.example/red-clothes.png".to_string(),
                "https://images.example/yellow-hat.png".to_string(),
            ]),
            reasoning_effort: None,
        };

        let chat = serde_json::to_value(build_generate_text_chat_request(&request).unwrap())
            .unwrap();
        let chat_content = chat
            .get("messages")
            .and_then(Value::as_array)
            .and_then(|messages| messages.first())
            .and_then(|message| message.get("content"));
        assert_eq!(
            chat_content,
            Some(&serde_json::json!([
                { "type": "text", "text": "图片 1：" },
                {
                    "type": "image_url",
                    "image_url": { "url": "https://images.example/red-clothes.png" }
                },
                { "type": "text", "text": "图片 2：" },
                {
                    "type": "image_url",
                    "image_url": { "url": "https://images.example/yellow-hat.png" }
                },
                {
                    "type": "text",
                    "text": "衣服参考图片 1；帽子参考图片 2。"
                }
            ]))
        );

        let responses =
            serde_json::to_value(build_generate_text_responses_request(&request).unwrap()).unwrap();
        let responses_content = responses
            .get("input")
            .and_then(Value::as_array)
            .and_then(|input| input.first())
            .and_then(|message| message.get("content"));
        assert_eq!(
            responses_content,
            Some(&serde_json::json!([
                { "type": "input_text", "text": "图片 1：" },
                {
                    "type": "input_image",
                    "image_url": "https://images.example/red-clothes.png"
                },
                { "type": "input_text", "text": "图片 2：" },
                {
                    "type": "input_image",
                    "image_url": "https://images.example/yellow-hat.png"
                },
                {
                    "type": "input_text",
                    "text": "衣服参考图片 1；帽子参考图片 2。"
                }
            ]))
        );
    }

    #[test]
    fn generic_text_request_rejects_an_unreadable_image_reference() {
        let request = GenerateTextRequest {
            text: "describe".to_string(),
            model: "vision-model".to_string(),
            api_key: "secret".to_string(),
            base_url: "https://gateway.example/v1".to_string(),
            reference_images: Some(vec!["/missing/local/image.png".to_string()]),
            reasoning_effort: None,
        };

        assert!(build_generate_text_chat_request(&request).is_err());
    }

    #[test]
    fn image_only_text_generation_omits_an_empty_user_prompt_part() {
        let request = GenerateTextRequest {
            text: "   ".to_string(),
            model: "vision-model".to_string(),
            api_key: "secret".to_string(),
            base_url: "https://gateway.example/v1".to_string(),
            reference_images: Some(vec!["data:image/png;base64,AAAA".to_string()]),
            reasoning_effort: None,
        };

        let body = serde_json::to_value(build_generate_text_chat_request(&request).unwrap()).unwrap();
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
        assert_eq!(content[1].get("type").and_then(Value::as_str), Some("image_url"));
    }

    #[test]
    fn extracts_text_from_chat_and_responses_api_payloads() {
        let chat = serde_json::json!({"choices": [{"message": {"content": " chat result "}}]});
        let responses = serde_json::json!({
            "output": [{"content": [{"type": "output_text", "text": " response result "}]}]
        });

        assert_eq!(extract_generated_text(&chat).unwrap(), " chat result ");
        assert_eq!(extract_generated_text(&responses).unwrap(), " response result ");
    }

    #[test]
    fn concatenates_all_responses_output_text_parts_and_ignores_reasoning() {
        let responses = serde_json::json!({
            "output": [
                {"type": "reasoning", "text": "hidden chain of thought"},
                {
                    "type": "message",
                    "content": [
                        {"type": "output_text", "text": "first "},
                        {"type": "output_text", "text": "second"},
                        {"type": "refusal", "text": "not result text"}
                    ]
                }
            ]
        });

        assert_eq!(extract_generated_text(&responses).unwrap(), "first second");
    }
}
