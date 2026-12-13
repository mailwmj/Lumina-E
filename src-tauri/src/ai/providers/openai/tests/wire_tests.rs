use super::*;

async fn capture_transparent_wire(
    server: &mut crate::ai::providers::wire_test_capture::WireServer,
    adapter: Adapter,
    profile: Value,
    enabled: bool,
    reference_count: usize,
) -> crate::ai::providers::wire_test_capture::Capture {
    let route = make_route(&server.url, adapter, AuthType::Bearer,
        "test-key-SENTINEL-37d29c", "studio-test", vec![], profile);
    let request = ManagedImageRequest {
        job_id: "job-wire".into(),
        prompt: "test".into(),
        aspect_ratio: "16:9".into(),
        resolution: "2K".into(),
        reference_images: (0..reference_count).map(|_| sample_png_data_url()).collect(),
        transparent_background: enabled,
        extra_params: None,
    };
    let client = build_upstream_client(Duration::from_secs(10)).unwrap();
    submit_managed_openai_image(&client, &route, &request).await.unwrap();
    let capture = server.take();
    server.assert_empty();
    capture
}

#[tokio::test]
async fn openai_transparent_generation_and_json_edit_only_add_background() {
    use crate::ai::providers::wire_test_capture::{Body, WireServer};
    let mut server = WireServer::start().await;
    for adapter in [Adapter::OpenaiImage, Adapter::OpenaiImageAsync] {
        for count in 0..=2 {
            let mut profile = json!({ "edit_format": "json_data_uri", "background": "transparent" });
            let enabled = capture_transparent_wire(&mut server, adapter, profile.clone(), true, count).await;
            let disabled = capture_transparent_wire(&mut server, adapter, profile.clone(), false, count).await;
            profile["background"] = json!("omit");
            let omitted = capture_transparent_wire(&mut server, adapter, profile, false, count).await;
            assert_eq!(enabled.path, if count == 0 { "/v1beta/images/generations" } else { "/v1beta/images/edits" });
            assert_eq!(enabled.path, disabled.path);
            assert_eq!(disabled.path, omitted.path);
            let (Body::Json(enabled), Body::Json(disabled), Body::Json(omitted)) =
                (enabled.body, disabled.body, omitted.body) else { panic!("expected JSON requests") };
            assert_eq!(disabled, omitted);
            let mut enabled: Value = serde_json::from_str(&enabled).unwrap();
            assert_eq!(enabled.as_object_mut().unwrap().remove("background"), Some(json!("transparent")));
            let disabled: Value = serde_json::from_str(&disabled).unwrap();
            assert_eq!(enabled, disabled);
            assert!(!disabled.as_object().unwrap().contains_key("background"));
        }
    }
}

#[tokio::test]
async fn openai_transparent_multipart_edit_preserves_all_reference_parts() {
    use crate::ai::providers::wire_test_capture::{Body, WireServer};
    let mut server = WireServer::start().await;
    for adapter in [Adapter::OpenaiImage, Adapter::OpenaiImageAsync] {
        for image_field_mode in ["bracket_when_multiple", "first_single_rest_bracket"] {
            for count in 1..=2 {
                let profile = json!({ "multipart_image_field": image_field_mode, "background": "transparent" });
                let enabled = capture_transparent_wire(&mut server, adapter, profile.clone(), true, count).await;
                let disabled = capture_transparent_wire(&mut server, adapter, profile, false, count).await;
                assert_eq!(enabled.path, "/v1beta/images/edits");
                assert_eq!(enabled.path, disabled.path);
                let (Body::Multipart(mut enabled), Body::Multipart(disabled)) = (enabled.body, disabled.body)
                else { panic!("expected multipart requests") };
                let background = STANDARD.encode(b"Content-Disposition: form-data; name=\"background\"\r\n\r\ntransparent");
                let index = enabled.iter().position(|part| part == &background).unwrap();
                enabled.remove(index);
                assert_eq!(enabled, disabled);
                let images: Vec<_> = disabled.into_iter().filter_map(|part| {
                    let bytes = STANDARD.decode(part).unwrap();
                    let header = bytes.split(|byte| *byte == b'\r').next().unwrap();
                    let header = std::str::from_utf8(header).unwrap();
                    let name = header.strip_prefix("Content-Disposition: form-data; name=\"")?.split('"').next()?;
                    name.starts_with("image").then(|| name.to_owned())
                }).collect();
                let expected = match (count, image_field_mode) {
                    (1, _) => vec!["image"],
                    (2, "first_single_rest_bracket") => vec!["image", "image[]"],
                    _ => vec!["image[]", "image[]"],
                };
                assert_eq!(images, expected);
            }
        }
    }
}

#[tokio::test]
async fn v1_differential_all_19_registered_archetypes_full_matrix_exact_equality() {
    use crate::ai::providers::wire_test_capture::{WireGoldens, WireServer};
    let mut server = WireServer::start().await;
    let client = build_upstream_client(Duration::from_secs(10)).unwrap();
    let mut goldens = WireGoldens::default();
    // Complete codename differential matrix covering all 19 currently registered upstream
    // image models across 7 behavioral archetypes (Standard=1, PixelAsync=1, ResolutionTable=1,
    // AsyncFixedWithQuality=12, AsyncFixedOmitQualityNoEdit=3, AsyncFixedOmitQualityWithEdit=1,
    // plus UnifiedTier=1) x 5 resolutions x 5 aspect ratios x (0, 1, 2 reference images).
    let full_resolution_table = json!({
        "1K": {
            "1:1": "1024x1024", "3:2": "1536x1024", "2:3": "1024x1536",
            "4:3": "1536x1152", "3:4": "1152x1536", "5:4": "1520x1216",
            "4:5": "1216x1520", "16:9": "1536x864", "9:16": "864x1536",
            "2:1": "1536x768", "1:2": "768x1536", "3:1": "1536x512",
            "1:3": "512x1536", "7:4": "1664x944", "4:7": "944x1664"
        },
        "2K": {
            "1:1": "2048x2048", "3:2": "2048x1360", "2:3": "1360x2048",
            "4:3": "2048x1536", "3:4": "1536x2048", "5:4": "2048x1632",
            "4:5": "1632x2048", "16:9": "2048x1152", "9:16": "1152x2048",
            "2:1": "2048x1024", "1:2": "1024x2048", "3:1": "2048x688",
            "1:3": "688x2048", "7:4": "2208x1264", "4:7": "1264x2208"
        },
        "4K": {
            "1:1": "2880x2880", "3:2": "3520x2352", "2:3": "2352x3520",
            "4:3": "3840x2880", "3:4": "2880x3840", "5:4": "3840x3072",
            "4:5": "3072x3840", "16:9": "3840x2160", "9:16": "2160x3840",
            "2:1": "3840x1920", "1:2": "1920x3840", "3:1": "3840x1280",
            "1:3": "1280x3840", "7:4": "3808x2176", "4:7": "2176x3808"
        }
    });

    #[derive(Clone, Copy)]
    enum LegacySpec {
        Standard,
        PixelAsync,
        ResolutionTable,
        AsyncFixedWithQuality,
        AsyncFixedOmitQualityNoEdit,
        AsyncFixedOmitQualityWithEdit,
        AsyncUnifiedTier,
    }

    let registered_models: Vec<(&str, Adapter, Value, LegacySpec)> = vec![
        // 1 Standard
        ("upstream-model-r", Adapter::OpenaiImage, json!({}), LegacySpec::Standard),
        // 1 PixelAsync (JsonDataUri)
        (
            "upstream-model-q",
            Adapter::OpenaiImageAsync,
            json!({
                "quality": "from_resolution",
                "size_mode": "pixel_from_ratio",
                "send_ratio": false,
                "response_format": "b64_json",
                "async_mode": true,
                "edit_format": "json_data_uri"
            }),
            LegacySpec::PixelAsync,
        ),
        // 1 ResolutionTable (output_format=png, first_single_rest_bracket)
        (
            "upstream-model-t",
            Adapter::OpenaiImage,
            json!({
                "quality": "auto",
                "size_mode": "resolution_table",
                "size_table": full_resolution_table,
                "output_format": "png",
                "response_format": "b64_json",
                "multipart_image_field": "first_single_rest_bracket"
            }),
            LegacySpec::ResolutionTable,
        ),
        // 12 AsyncFixedWithQuality
        ("upstream-model-a", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
        ("upstream-model-e", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
        ("upstream-model-f", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
        ("upstream-model-g", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
        ("upstream-model-i", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
        ("upstream-model-j", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
        ("upstream-model-k", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
        ("upstream-model-l", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
        ("upstream-model-m", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
        ("upstream-model-n", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
        ("upstream-model-o", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
        ("upstream-model-p", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"none"}), LegacySpec::AsyncFixedWithQuality),
        // 3 AsyncFixedOmitQualityNoEdit
        ("upstream-model-b", Adapter::OpenaiImageAsync, json!({"quality":"omit","supports_reference_images":false}), LegacySpec::AsyncFixedOmitQualityNoEdit),
        ("upstream-model-c", Adapter::OpenaiImageAsync, json!({"quality":"omit","supports_reference_images":false}), LegacySpec::AsyncFixedOmitQualityNoEdit),
        ("upstream-model-d", Adapter::OpenaiImageAsync, json!({"quality":"omit","supports_reference_images":false}), LegacySpec::AsyncFixedOmitQualityNoEdit),
        // 1 AsyncFixedOmitQualityWithEdit
        ("upstream-model-h", Adapter::OpenaiImageAsync, json!({"quality":"omit","supports_reference_images":true}), LegacySpec::AsyncFixedOmitQualityWithEdit),
        // +1 UnifiedTier archetype
        ("upstream-model-s", Adapter::OpenaiImageAsync, json!({"quality":"high","size_mode":"tier","allowed_size_tiers":["1K","2K","4K"]}), LegacySpec::AsyncUnifiedTier),
    ];
    assert_eq!(registered_models.len(), 20);

    let resolutions = ["1K", "2K", "4K", "4096x1024", "other"];
    let ratios = ["1:1", "16:9", "3:2", "3:4", "1:2"];

    for (codename, adapter, mut wire, spec) in registered_models {
        wire["background"] = json!("transparent");
        let route = make_route(&server.url, adapter, AuthType::Bearer,
            "test-key-SENTINEL-4c7ab1", codename, vec![], wire);
        let profile = ImageRequestProfile::from_route_value(adapter, &route.request_profile);
        for resolution in resolutions {
            for ratio in ratios {
                let expected_gen = match spec {
                    LegacySpec::Standard => {
                        let mut obj = json!({
                            "model": codename,
                            "prompt": "audit",
                            "n": 1,
                            "size": resolve_standard_bucket_size(ratio),
                        });
                        if let Some(q) = match resolution {
                            "1K" => Some("low"),
                            "2K" => Some("medium"),
                            "4K" => Some("high"),
                            _ => None,
                        } {
                            obj["quality"] = json!(q);
                        }
                        obj
                    }
                    LegacySpec::PixelAsync => {
                        let mut obj = json!({
                            "model": codename,
                            "prompt": "audit",
                            "n": 1,
                            "size": resolve_pixel_image_size(resolution, ratio),
                            "response_format": "b64_json",
                            "async": true,
                        });
                        if let Some(q) = match resolution {
                            "1K" => Some("low"),
                            "2K" => Some("medium"),
                            "4K" => Some("high"),
                            _ => None,
                        } {
                            obj["quality"] = json!(q);
                        }
                        obj
                    }
                    LegacySpec::ResolutionTable => {
                        let size = match (resolution, ratio) {
                            ("1K", "1:1") => "1024x1024".to_string(),
                            ("1K", "16:9") => "1536x864".to_string(),
                            ("1K", "3:2") => "1536x1024".to_string(),
                            ("1K", "3:4") => "1152x1536".to_string(),
                            ("1K", "1:2") => "768x1536".to_string(),
                            ("2K", "1:1") => "2048x2048".to_string(),
                            ("2K", "16:9") => "2048x1152".to_string(),
                            ("2K", "3:2") => "2048x1360".to_string(),
                            ("2K", "3:4") => "1536x2048".to_string(),
                            ("2K", "1:2") => "1024x2048".to_string(),
                            ("4K", "1:1") => "2880x2880".to_string(),
                            ("4K", "16:9") => "3840x2160".to_string(),
                            ("4K", "3:2") => "3520x2352".to_string(),
                            ("4K", "3:4") => "2880x3840".to_string(),
                            ("4K", "1:2") => "1920x3840".to_string(),
                            _ => resolve_pixel_image_size(resolution, ratio),
                        };
                        json!({
                            "model": codename,
                            "prompt": "audit",
                            "n": 1,
                            "size": size,
                            "quality": "auto",
                            "output_format": "png",
                            "response_format": "b64_json",
                        })
                    }
                    LegacySpec::AsyncFixedWithQuality => json!({
                        "model": codename,
                        "prompt": "audit",
                        "n": 1,
                        "ratio": ratio,
                        "quality": "high",
                        "response_format": "url",
                        "async": true,
                    }),
                    LegacySpec::AsyncFixedOmitQualityNoEdit
                    | LegacySpec::AsyncFixedOmitQualityWithEdit => json!({
                        "model": codename,
                        "prompt": "audit",
                        "n": 1,
                        "ratio": ratio,
                        "response_format": "url",
                        "async": true,
                    }),
                    LegacySpec::AsyncUnifiedTier => {
                        let mut obj = json!({
                            "model": codename,
                            "prompt": "audit",
                            "n": 1,
                            "ratio": ratio,
                            "quality": "high",
                            "response_format": "url",
                            "async": true,
                        });
                        if matches!(resolution, "1K" | "2K" | "4K") {
                            obj["size"] = json!(resolution);
                        }
                        obj
                    }
                };

                // 0 reference images: exact full-object JSON equality
                let actual_gen =
                    build_profile_generation_body(&profile, codename, "audit", ratio, resolution, false);
                assert_eq!(
                    actual_gen, expected_gen,
                    "generation body mismatch for {codename} {resolution}/{ratio}"
                );

                // 1 & 2 reference images: capability + edit fields + multipart field names
                let expected_supports_refs =
                    !matches!(spec, LegacySpec::AsyncFixedOmitQualityNoEdit);
                assert_eq!(profile.supports_reference_images, expected_supports_refs);
                for reference_count in 0..=2 {
                    let result = submit_managed_openai_image(&client, &route, &ManagedImageRequest {
                        job_id: "wire-audit".into(),
                        prompt: "audit".into(),
                        aspect_ratio: ratio.into(),
                        resolution: resolution.into(),
                        reference_images: (0..reference_count).map(|_| sample_png_data_url()).collect(),
                        transparent_background: false,
                        extra_params: None,
                    }).await;
                    let capture = if reference_count == 0 || expected_supports_refs {
                        assert!(matches!(result.unwrap(), ManagedTaskSubmission::Succeeded(_)));
                        Some(server.take())
                    } else {
                        assert_eq!(result.unwrap_err(), ManagedError::non_retryable(ManagedErrorCode::InvalidInput));
                        None
                    };
                    server.assert_empty();
                    goldens.push(format!("{codename}/{resolution}/{ratio}/{reference_count}"), capture);
                }
                if expected_supports_refs {
                    let expected_edit_format = if matches!(spec, LegacySpec::PixelAsync) {
                        ImageEditFormat::JsonDataUri
                    } else {
                        ImageEditFormat::Multipart
                    };
                    assert_eq!(profile.edit_format, expected_edit_format);
                    if expected_edit_format == ImageEditFormat::Multipart {
                        let edit_map: BTreeMap<String, String> = build_profile_edit_text_fields(
                            &profile, codename, "audit", ratio, resolution,
                            false,
                        )
                        .into_iter()
                        .collect();
                        let expected_map: BTreeMap<String, String> = expected_gen
                            .as_object()
                            .unwrap()
                            .iter()
                            .map(|(k, v)| {
                                let s = match v {
                                    Value::String(s) => s.clone(),
                                    Value::Bool(b) => b.to_string(),
                                    Value::Number(n) => n.to_string(),
                                    other => other.to_string(),
                                };
                                (k.clone(), s)
                            })
                            .collect();
                        assert_eq!(
                            edit_map, expected_map,
                            "multipart text fields mismatch for {codename} {resolution}/{ratio}"
                        );
                        // 1 ref: always ["image"]
                        assert_eq!(profile.resolve_multipart_image_field_at(0, 1), "image");
                        // 2 refs: ResolutionTable -> ["image", "image[]"], others -> ["image[]", "image[]"]
                        let two_ref_fields = [
                            profile.resolve_multipart_image_field_at(0, 2),
                            profile.resolve_multipart_image_field_at(1, 2),
                        ];
                        let expected_two_ref = if matches!(spec, LegacySpec::ResolutionTable) {
                            ["image", "image[]"]
                        } else {
                            ["image[]", "image[]"]
                        };
                        assert_eq!(
                            two_ref_fields, expected_two_ref,
                            "2-ref attachment fields mismatch for {codename}"
                        );
                    }
                }
            }
        }
    }
    goldens.assert_matches(include_str!("../../fixtures/g1-openai-wire.json"));
}
