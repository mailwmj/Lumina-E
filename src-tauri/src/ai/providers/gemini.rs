use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use tracing::{info, warn};
use url::Url;

use super::image_input::load_reference_image;
use super::openai::ImageRequestProfile;
use crate::ai::error::{
    has_gemini_content_block, map_reqwest_error, map_upstream_http_error,
    map_upstream_task_failed,
};
use crate::ai::{
    build_route_headers, resolve_route_path, strip_origin_if_same, ManagedImageRequest,
    ManagedTaskHandle, ManagedTaskPollResult, ManagedTaskSubmission,
};
use crate::managed::{ManagedError, ManagedErrorCode, Route};

fn normalized_gemini_base_url(base_url: &Url) -> Url {
    let mut normalized = base_url.clone();
    if normalized.path().trim_matches('/').is_empty() {
        normalized.set_path("/v1beta");
    }
    normalized.set_query(None);
    normalized.set_fragment(None);
    normalized
}

fn fallback_v1beta_base_url(base_url: &Url) -> Option<Url> {
    let mut url = base_url.clone();
    let path = url.path().trim_end_matches('/');
    let path_prefix = path.strip_suffix("/v1")?;
    url.set_path(&format!("{path_prefix}/v1beta"));
    Some(url)
}

fn generate_content_endpoint(base_url: &Url, upstream_model_id: &str) -> Result<Url, ManagedError> {
    let path = format!(
        "models/{}:generateContent",
        urlencoding::encode(upstream_model_id)
    );
    resolve_route_path(base_url, &path)
}

fn is_html_not_found(status: StatusCode, body: &str) -> bool {
    if status != StatusCode::NOT_FOUND {
        return false;
    }
    let trimmed = body.trim_start().to_ascii_lowercase();
    trimmed.starts_with("<!doctype html") || trimmed.starts_with("<html")
}

async fn build_request_body(
    client: &Client,
    profile: &ImageRequestProfile,
    request: &ManagedImageRequest,
) -> Result<Value, ManagedError> {
    let background = profile.resolve_background(request.transparent_background);
    let mut parts = vec![json!({ "text": request.prompt })];
    for source in &request.reference_images {
        let image = load_reference_image(client, source)
            .await
            .map_err(|_| ManagedError::non_retryable(ManagedErrorCode::InvalidInput))?;
        let mut part = json!({
            "inlineData": {
                "mimeType": image.mime_type,
                "data": STANDARD.encode(image.bytes),
            }
        });
        if background.is_some() {
            part["imageMetadata"] = json!({ "referenceType": "BASE_IMAGE" });
        }
        parts.push(part);
    }

    let mut body = json!({
        "contents": [{
            "role": "user",
            "parts": parts,
        }],
        "generationConfig": {
            "responseModalities": ["TEXT", "IMAGE"],
            "imageConfig": {
                "aspectRatio": request.aspect_ratio,
                "imageSize": request.resolution,
            }
        }
    });
    if let Some(background) = background {
        body["generationConfig"]["imageConfig"]["background"] = json!(background);
    }
    Ok(body)
}

fn response_image_source(body: &Value) -> Option<String> {
    for pointer in [
        "/assets/0/signed_url",
        "/assets/0/url",
        "/output/url",
        "/data/0/url",
    ] {
        if let Some(url) = body.pointer(pointer).and_then(Value::as_str) {
            let trimmed = url.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }

    body.get("candidates")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|candidate| {
            candidate
                .pointer("/content/parts")
                .and_then(Value::as_array)
        })
        .flatten()
        .find_map(|part| {
            let inline_data = part.get("inlineData").or_else(|| part.get("inline_data"))?;
            let data = inline_data.get("data").and_then(Value::as_str)?.trim();
            if data.is_empty() {
                return None;
            }
            let mime_type = inline_data
                .get("mimeType")
                .or_else(|| inline_data.get("mime_type"))
                .and_then(Value::as_str)
                .filter(|value| value.starts_with("image/"))
                .unwrap_or("image/png");
            Some(format!("data:{};base64,{}", mime_type, data))
        })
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

async fn post_json(
    client: &Client,
    endpoint: Url,
    route: &Route,
    body: &Value,
    job_id: &str,
) -> Result<(StatusCode, String), ManagedError> {
    let headers = build_route_headers(route)?;
    let response = client
        .post(endpoint)
        .headers(headers)
        .json(body)
        .send()
        .await
        .map_err(|error| {
            let mapped = map_reqwest_error(&error);
            warn!(
                job_id = job_id,
                stage = "submit",
                code = mapped.code.as_str(),
                "upstream gemini submit transport error"
            );
            mapped
        })?;

    let status = response.status();
    let raw = response.text().await.map_err(|error| {
        let mapped = map_reqwest_error(&error);
        warn!(
            job_id = job_id,
            stage = "submit",
            http_status = status.as_u16(),
            code = mapped.code.as_str(),
            "upstream gemini submit read error"
        );
        mapped
    })?;
    Ok((status, raw))
}

pub(crate) async fn submit_managed_gemini_image(
    client: &Client,
    route: &Route,
    request: &ManagedImageRequest,
) -> Result<ManagedTaskSubmission, ManagedError> {
    let profile = ImageRequestProfile::from_route_value(route.adapter, &route.request_profile);
    if !request.reference_images.is_empty() && !profile.supports_reference_images {
        warn!(
            job_id = request.job_id.as_str(),
            stage = "submit",
            code = ManagedErrorCode::InvalidInput.as_str(),
            "reference images rejected by request profile"
        );
        return Err(ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
    }

    let base_url = normalized_gemini_base_url(&route.base_url);
    let endpoint = generate_content_endpoint(&base_url, &route.upstream_model_id)?;
    let body = build_request_body(client, &profile, request).await?;

    let (mut status, mut raw) =
        post_json(client, endpoint, route, &body, request.job_id.as_str()).await?;

    if is_html_not_found(status, raw.as_str()) {
        if let Some(fallback_base) = fallback_v1beta_base_url(&base_url) {
            let fallback_endpoint =
                generate_content_endpoint(&fallback_base, &route.upstream_model_id)?;
            let (fallback_status, fallback_raw) = post_json(
                client,
                fallback_endpoint,
                route,
                &body,
                request.job_id.as_str(),
            )
            .await?;
            status = fallback_status;
            raw = fallback_raw;
        }
    }

    let parsed_body = serde_json::from_str::<Value>(&raw).ok();
    if !status.is_success() {
        let mapped = map_upstream_http_error(status, parsed_body.as_ref(), false);
        warn!(
            job_id = request.job_id.as_str(),
            stage = "submit",
            http_status = status.as_u16(),
            code = mapped.code.as_str(),
            "upstream gemini submit failed"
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
            "upstream gemini submit invalid json"
        );
        mapped
    })?;

    info!(
        job_id = request.job_id.as_str(),
        stage = "submit",
        http_status = status.as_u16(),
        "upstream gemini submit accepted"
    );

    if let Some(image_source) = response_image_source(&body) {
        return Ok(ManagedTaskSubmission::Succeeded(image_source));
    }

    if has_gemini_content_block(&body) {
        warn!(
            job_id = request.job_id.as_str(),
            stage = "submit",
            http_status = status.as_u16(),
            code = ManagedErrorCode::ContentFiltered.as_str(),
            "upstream gemini content filtered"
        );
        return Err(ManagedError::non_retryable(
            ManagedErrorCode::ContentFiltered,
        ));
    }

    if status == StatusCode::ACCEPTED || response_task_id(&body).is_some() {
        let task_id = response_task_id(&body)
            .ok_or_else(|| ManagedError::retryable(ManagedErrorCode::UpstreamError))?;
        return Ok(ManagedTaskSubmission::Queued(ManagedTaskHandle {
            task_id,
            status_path: task_status_path(route, &body),
            result_path: None,
        }));
    }

    Err(ManagedError::retryable(ManagedErrorCode::UpstreamError))
}

pub(crate) async fn poll_managed_gemini_image(
    client: &Client,
    route: &Route,
    job_id: &str,
    handle: &ManagedTaskHandle,
) -> Result<ManagedTaskPollResult, ManagedError> {
    let base_url = normalized_gemini_base_url(&route.base_url);
    let fallback_path = format!(
        "/v1/images/tasks/{}?view=summary",
        urlencoding::encode(handle.task_id.as_str())
    );
    let endpoint = match handle.status_path.as_deref() {
        Some(path) => resolve_route_path(&base_url, path)?,
        None => resolve_route_path(&base_url, &fallback_path)?,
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
                "upstream gemini poll transport error"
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
            "upstream gemini poll read error"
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
            "upstream gemini poll failed"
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
            "upstream gemini poll invalid json"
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
        "upstream gemini poll responded"
    );

    match task_status.as_str() {
        "failed" | "cancelled" | "canceled" => {
            let mapped = map_upstream_task_failed(Some(&body));
            warn!(
                job_id = job_id,
                stage = "poll",
                http_status = status.as_u16(),
                code = mapped.code.as_str(),
                "upstream gemini task failed"
            );
            Ok(ManagedTaskPollResult::Failed(mapped))
        }
        "uncertain" => Ok(response_image_source(&body)
            .map(ManagedTaskPollResult::Succeeded)
            .unwrap_or(ManagedTaskPollResult::Running)),
        "succeeded" | "success" | "completed" | "finished" => {
            if let Some(source) = response_image_source(&body) {
                return Ok(ManagedTaskPollResult::Succeeded(source));
            }
            if has_gemini_content_block(&body) {
                return Ok(ManagedTaskPollResult::Failed(ManagedError::non_retryable(
                    ManagedErrorCode::ContentFiltered,
                )));
            }
            Err(ManagedError::non_retryable(ManagedErrorCode::UpstreamError))
        }
        _ => Ok(ManagedTaskPollResult::Running),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::providers::openai::build_upstream_client;
    use crate::managed::{Adapter, AuthType, Secret};
    use std::time::Duration;

    fn make_gemini_route(base_url: &str, api_key: &str) -> Route {
        Route {
            revision: "rev-g1".to_string(),
            key_id: Some(1),
            adapter: Adapter::GeminiImage,
            base_url: Url::parse(base_url).unwrap(),
            auth: AuthType::XGoogApiKey,
            api_key: Secret::new(api_key),
            upstream_model_id: "upstream-model-g".to_string(),
            extra_headers: vec![(
                "x-custom-auth".to_string(),
                Secret::new("test-hdr-SENTINEL-g"),
            )],
            request_profile: json!({}),
        }
    }

    #[tokio::test]
    async fn gemini_transparency_is_opt_in_and_marks_each_reference_image() {
        use super::super::wire_test_capture::{Body, WireServer};
        let mut server = WireServer::start().await;
        let mut route = make_gemini_route(&server.url, "test-key-SENTINEL-a8396d");
        route.request_profile = json!({ "background": "TRANSPARENT" });
        let client = build_upstream_client(Duration::from_secs(10)).unwrap();
        let references = [2, 4].map(|size| {
            let mut bytes = std::io::Cursor::new(Vec::new());
            image::DynamicImage::new_rgb8(size, size).write_to(&mut bytes, image::ImageFormat::Png).unwrap();
            bytes.into_inner()
        });
        let mut request = ManagedImageRequest {
            job_id: "gemini-wire".into(),
            prompt: "test".into(),
            aspect_ratio: "1:1".into(),
            resolution: "2K".into(),
            reference_images: references.iter().map(|bytes| format!("data:image/png;base64,{}", STANDARD.encode(bytes))).collect(),
            transparent_background: false,
            extra_params: None,
        };
        submit_managed_gemini_image(&client, &route, &request).await.unwrap();
        let disabled = server.take();
        request.transparent_background = true;
        submit_managed_gemini_image(&client, &route, &request).await.unwrap();
        let enabled = server.take();
        server.assert_empty();
        assert_eq!(enabled.path, disabled.path);
        let (Body::Json(enabled), Body::Json(disabled)) = (enabled.body, disabled.body) else { panic!("expected JSON requests") };
        let mut enabled: Value = serde_json::from_str(&enabled).unwrap();
        let disabled: Value = serde_json::from_str(&disabled).unwrap();
        assert_eq!(enabled["generationConfig"]["responseModalities"], json!(["TEXT", "IMAGE"]));
        assert_eq!(enabled["generationConfig"]["imageConfig"].as_object_mut().unwrap().remove("background"), Some(json!("TRANSPARENT")));
        let parts = enabled["contents"][0]["parts"].as_array_mut().unwrap();
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0], json!({"text": "test"}));
        for (part, bytes) in parts[1..].iter_mut().zip(references) {
            assert_eq!(part.as_object_mut().unwrap().remove("imageMetadata"), Some(json!({ "referenceType": "BASE_IMAGE" })));
            assert_eq!(part["inlineData"]["mimeType"], json!("image/png"));
            let data = part["inlineData"]["data"].as_str().unwrap();
            assert!(!data.starts_with("data:"));
            assert_eq!(STANDARD.decode(data).unwrap(), bytes);
        }
        assert_eq!(enabled, disabled);
    }

    #[tokio::test]
    async fn gemini_opaque_wire_matches_pre_g1_matrix() {
        use crate::ai::providers::wire_test_capture::{WireGoldens, WireServer};
        use image::{DynamicImage, ImageFormat};
        use std::io::Cursor;

        let mut server = WireServer::start().await;
        let mut route = make_gemini_route(&server.url, "test-key-SENTINEL-6bb4ca");
        route.request_profile = json!({"background":"TRANSPARENT"});
        let client = build_upstream_client(Duration::from_secs(10)).unwrap();
        let refs: Vec<_> = [2, 4].into_iter().map(|size| {
            let mut bytes = Cursor::new(Vec::new());
            DynamicImage::new_rgb8(size, size).write_to(&mut bytes, ImageFormat::Png).unwrap();
            format!("data:image/png;base64,{}", STANDARD.encode(bytes.into_inner()))
        }).collect();
        let mut goldens = WireGoldens::default();
        for resolution in ["1K", "2K", "4K", "4096x1024", "other"] {
            for aspect_ratio in ["1:1", "16:9", "3:2", "3:4", "1:2"] {
                for reference_count in 0..=2 {
                    let request = ManagedImageRequest {
                        job_id: "wire-audit".into(),
                        prompt: "audit".into(),
                        aspect_ratio: aspect_ratio.into(),
                        resolution: resolution.into(),
                        reference_images: refs[..reference_count].to_vec(),
                        transparent_background: false,
                        extra_params: None,
                    };
                    assert!(matches!(submit_managed_gemini_image(&client, &route, &request).await.unwrap(), ManagedTaskSubmission::Succeeded(_)));
                    goldens.push(format!("{resolution}/{aspect_ratio}/{reference_count}"), Some(server.take()));
                    server.assert_empty();
                }
            }
        }
        goldens.assert_matches(include_str!("fixtures/g1-gemini-wire.json"));
    }

    #[tokio::test]
    async fn submits_sync_inline_image_with_route_auth_headers() {
        let mut server = mockito::Server::new_async().await;
        let sentinel_key = "test-key-SENTINEL-gemini-1";
        let mock = server
            .mock("POST", "/v1beta/models/upstream-model-g:generateContent")
            .match_header("x-goog-api-key", sentinel_key)
            .match_header("x-custom-auth", "test-hdr-SENTINEL-g")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                r#"{"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"image/png","data":"AQID"}}]}}]}"#,
            )
            .expect(1)
            .create_async()
            .await;

        let route = make_gemini_route(&format!("{}/v1beta", server.url()), sentinel_key);
        let client = build_upstream_client(Duration::from_secs(10)).unwrap();
        let req = ManagedImageRequest {
            job_id: "job-g1".to_string(),
            prompt: "draw".to_string(),
            aspect_ratio: "4:3".to_string(),
            resolution: "2K".to_string(),
            reference_images: vec![],
            transparent_background: false,
            extra_params: None,
        };

        let result = submit_managed_gemini_image(&client, &route, &req)
            .await
            .unwrap();
        assert!(matches!(
            result,
            ManagedTaskSubmission::Succeeded(src) if src == "data:image/png;base64,AQID"
        ));
        mock.assert_async().await;
    }

    #[tokio::test]
    async fn submits_and_polls_async_gateway_task_without_storing_origin() {
        let mut server = mockito::Server::new_async().await;
        let sentinel_key = "test-key-SENTINEL-gemini-2";
        let submit = server
            .mock("POST", "/v1beta/models/upstream-model-g:generateContent")
            .match_header("x-goog-api-key", sentinel_key)
            .with_status(202)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "task_id": "task-g-001",
                    "status": "queued",
                    "status_url": format!("{}/v1/images/tasks/task-g-001?view=summary", server.url())
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let poll = server
            .mock("GET", "/v1/images/tasks/task-g-001?view=summary")
            .match_header("x-goog-api-key", sentinel_key)
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(r#"{"status":"completed","data":[{"url":"https://upstream.invalid/out.png"}]}"#)
            .expect(1)
            .create_async()
            .await;

        let route = make_gemini_route(&format!("{}/v1beta", server.url()), sentinel_key);
        let client = build_upstream_client(Duration::from_secs(10)).unwrap();
        let req = ManagedImageRequest {
            job_id: "job-g2".to_string(),
            prompt: "draw".to_string(),
            aspect_ratio: "1:1".to_string(),
            resolution: "1K".to_string(),
            reference_images: vec![],
            transparent_background: false,
            extra_params: None,
        };

        let handle = match submit_managed_gemini_image(&client, &route, &req)
            .await
            .unwrap()
        {
            ManagedTaskSubmission::Queued(h) => h,
            ManagedTaskSubmission::Succeeded(_) => panic!("expected queued"),
        };
        assert_eq!(handle.task_id, "task-g-001");
        assert_eq!(
            handle.status_path.as_deref(),
            Some("/v1/images/tasks/task-g-001?view=summary")
        );

        let polled = poll_managed_gemini_image(&client, &route, "job-g2", &handle)
            .await
            .unwrap();
        assert!(matches!(
            polled,
            ManagedTaskPollResult::Succeeded(url) if url == "https://upstream.invalid/out.png"
        ));

        submit.assert_async().await;
        poll.assert_async().await;
    }

    #[tokio::test]
    async fn maps_gemini_safety_block_to_content_filtered() {
        let mut server = mockito::Server::new_async().await;
        let _mock = server
            .mock("POST", "/v1beta/models/upstream-model-g:generateContent")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(r#"{"promptFeedback":{"blockReason":"SAFETY"}}"#)
            .create_async()
            .await;

        let route = make_gemini_route(&format!("{}/v1beta", server.url()), "test-key-SENTINEL-g3");
        let client = build_upstream_client(Duration::from_secs(10)).unwrap();
        let req = ManagedImageRequest {
            job_id: "job-g3".to_string(),
            prompt: "blocked".to_string(),
            aspect_ratio: "1:1".to_string(),
            resolution: "1K".to_string(),
            reference_images: vec![],
            transparent_background: false,
            extra_params: None,
        };

        let err = submit_managed_gemini_image(&client, &route, &req)
            .await
            .unwrap_err();
        assert_eq!(
            err,
            ManagedError::non_retryable(ManagedErrorCode::ContentFiltered)
        );
    }

    #[tokio::test]
    async fn s1_and_b1_gemini_inline_refs_html_404_v1beta_fallback_and_cross_origin_poll_rejection()
    {
        let mut server = mockito::Server::new_async().await;
        let mut evil = mockito::Server::new_async().await;
        let sentinel_key = "test-key-SENTINEL-g4";

        // 1. HTML 404 on /v1 falls back to /v1beta with inline reference image payload
        let v1_html_404 = server
            .mock("POST", "/v1/models/upstream-model-g:generateContent")
            .with_status(404)
            .with_header("content-type", "text/html")
            .with_body("<html><body>not found</body></html>")
            .expect(1)
            .create_async()
            .await;

        let v1beta_ok = server
            .mock("POST", "/v1beta/models/upstream-model-g:generateContent")
            .match_header("x-goog-api-key", sentinel_key)
            .match_body(mockito::Matcher::PartialJson(json!({
                "contents": [{
                    "role": "user",
                    "parts": [
                        { "text": "character sheet" },
                        { "inlineData": { "mimeType": "image/png", "data": "iVBORw0KGgo=" } }
                    ]
                }],
                "generationConfig": {
                    "imageConfig": {
                        "aspectRatio": "4:3",
                        "imageSize": "4K"
                    }
                }
            })))
            .with_status(202)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "task_id": "task-g-fallback",
                    "status": "queued",
                    "status_url": format!("//{}/steal-gemini", evil.host_with_port())
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let evil_never_hit = evil
            .mock("GET", "/steal-gemini")
            .expect(0)
            .create_async()
            .await;

        let route = make_gemini_route(&format!("{}/v1", server.url()), sentinel_key);
        let client = build_upstream_client(Duration::from_secs(10)).unwrap();
        let req = ManagedImageRequest {
            job_id: "job-g4".to_string(),
            prompt: "character sheet".to_string(),
            aspect_ratio: "4:3".to_string(),
            resolution: "4K".to_string(),
            reference_images: vec!["data:image/png;base64,iVBORw0KGgo=".to_string()],
            transparent_background: false,
            extra_params: None,
        };

        let handle = match submit_managed_gemini_image(&client, &route, &req)
            .await
            .unwrap()
        {
            ManagedTaskSubmission::Queued(h) => h,
            ManagedTaskSubmission::Succeeded(_) => panic!("expected queued"),
        };
        assert_eq!(handle.task_id, "task-g-fallback");
        // Cross-origin protocol-relative status_url must be dropped at submit
        assert_eq!(handle.status_path, None);

        // Even if a forged cross-origin status_path is passed to poll, it must fail without hitting evil host
        let forged = ManagedTaskHandle {
            task_id: "task-g-fallback".to_string(),
            status_path: Some(format!("//{}/steal-gemini", evil.host_with_port())),
            result_path: None,
        };
        assert!(
            poll_managed_gemini_image(&client, &route, "job-g4", &forged)
                .await
                .is_err()
        );

        v1_html_404.assert_async().await;
        v1beta_ok.assert_async().await;
        evil_never_hit.assert_async().await;
    }
}
