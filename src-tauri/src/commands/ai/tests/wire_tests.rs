use super::*;

async fn assert_transparent_input_rejected(adapter: &str, profile: Value) {
    let (root, env) = temp_runtime_env();
    let mut cp = mockito::Server::new_async().await;
    let mut upstream = mockito::Server::new_async().await;
    let never = upstream.mock("POST", mockito::Matcher::Any).expect(0).create_async().await;
    let state = setup_managed_state_with_models(&mut cp, json!([{
        "public_model_id": "studio-test", "display_name": "Studio Test", "capability": "image", "sort_order": 1,
        "route": {
            "revision": "rev-0", "adapter_type": adapter, "base_url": upstream.url(), "auth_type": "bearer",
            "api_key": "test-key-SENTINEL-491af7", "upstream_model_id": "studio-wire", "extra_headers": {},
            "request_profile": profile
        }
    }])).await;
    let mut input: ImageJobInput = serde_json::from_value(json!({
        "public_model_id": "studio-test", "prompt": "test", "aspect_ratio": "1:1", "resolution": "2K",
        "output_scope": {"type":"project", "project_id":"test-proj"}
    })).unwrap();
    assert!(!input.transparent_background);
    if adapter == "openai_chat" {
        let err = submit_generate_image_job_with_env(env.clone(), None, &state, input.clone()).await.unwrap_err();
        assert_eq!(err, ManagedError::non_retryable(ManagedErrorCode::ModelUnavailable));
    }
    input.transparent_background = true;
    let err = submit_generate_image_job_with_env(env.clone(), None, &state, input).await.unwrap_err();
    assert_eq!(serde_json::to_value(err).unwrap(), json!({"code":"invalid_input", "retryable":false}));
    never.assert_async().await;
    assert!(!env.db_path.exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn transparent_submit_rejects_missing_background_without_upstream() {
    for profile in [json!({}), json!({"background":"omit"})] {
        assert_transparent_input_rejected("openai_image", profile).await;
    }
}

#[tokio::test]
async fn transparent_submit_rejects_jpeg_without_upstream() {
    for format in ["JPEG", "jPg"] {
        assert_transparent_input_rejected("gemini_image", json!({ "background": "TRANSPARENT", "output_format": format })).await;
    }
}

#[tokio::test]
async fn transparent_submit_rejects_chat_without_upstream() {
    assert_transparent_input_rejected("openai_chat", json!({"background":"transparent"})).await;
}

#[tokio::test]
async fn sync_and_async_jobs_persist_clean_files_and_never_leak_sentinels_to_public_job_sqlite_or_logs()
{
    use tracing::instrument::WithSubscriber;

    let capture = LogCaptureWriter::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(capture.clone())
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .finish();

    let sentinel_key = "test-key-SENTINEL-e2e-77a1";
    let sentinel_upstream_model = "upstream-model-SENTINEL-e2e";
    let sentinel_task_prefix = "task-SENTINEL-99a8";
    let sentinel_task_id = format!("{sentinel_task_prefix}-beef");

    let (root, env) = temp_runtime_env();

    async {
        let mut cp_server = mockito::Server::new_async().await;
        let mut upstream = mockito::Server::new_async().await;
        let (dirty_png, expected_pixels) =
            test_png_with_metadata("upstream.invalid-SENTINEL-meta");

        let _sync_gen = upstream
            .mock("POST", "/v1/images/generations")
            .match_body(mockito::Matcher::PartialJson(json!({
                "model": sentinel_upstream_model,
                "prompt": "sync apple",
                "background": "transparent"
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "data": [{ "url": format!("{}/assets/sync.png", upstream.url()) }]
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let _sync_asset = upstream
            .mock("GET", "/assets/sync.png")
            .with_status(200)
            .with_header("content-type", "image/png")
            .with_body(dirty_png.clone())
            .expect(1)
            .create_async()
            .await;

        let _async_gen = upstream
            .mock("POST", "/v1/images/generations")
            .match_body(mockito::Matcher::PartialJson(json!({
                "model": sentinel_upstream_model,
                "prompt": "async apple",
                "async": true
            })))
            .with_status(202)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "id": sentinel_task_id,
                    "task_id": sentinel_task_id,
                    "status": "running"
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let _async_poll_done = upstream
            .mock("GET", format!("/v1/images/{sentinel_task_id}").as_str())
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "id": sentinel_task_id,
                    "status": "completed",
                    "data": [{ "url": format!("{}/assets/async.png", upstream.url()) }]
                })
                .to_string(),
            )
            .expect(1)
            .create_async()
            .await;

        let _async_asset = upstream
            .mock("GET", "/assets/async.png")
            .with_status(200)
            .with_header("content-type", "image/png")
            .with_body(dirty_png.clone())
            .expect(1)
            .create_async()
            .await;

        let state = setup_managed_state_with_models(
            &mut cp_server,
            json!([
                {
                    "public_model_id": "studio-sync",
                    "display_name": "Studio Sync",
                    "capability": "image",
                    "sort_order": 1,
                    "options": {"supports_transparent_background": true},
                    "route": {
                        "revision": "rev-s1",
                        "adapter_type": "openai_image",
                        "base_url": format!("{}/v1", upstream.url()),
                        "auth_type": "bearer",
                        "api_key": sentinel_key,
                        "upstream_model_id": sentinel_upstream_model,
                        "extra_headers": {},
                        "request_profile": {"background": "transparent"}
                    }
                },
                {
                    "public_model_id": "studio-async",
                    "display_name": "Studio Async",
                    "capability": "image",
                    "sort_order": 2,
                    "route": {
                        "revision": "rev-a1",
                        "adapter_type": "openai_image_async",
                        "base_url": format!("{}/v1", upstream.url()),
                        "auth_type": "bearer",
                        "api_key": sentinel_key,
                        "upstream_model_id": sentinel_upstream_model,
                        "extra_headers": {},
                        "request_profile": {}
                    }
                }
            ]),
        )
        .await;

        let catalog = serde_json::to_value(state.catalog().await.unwrap()).unwrap();
        assert_eq!(catalog[0]["options"]["supports_transparent_background"], true);
        let catalog = catalog.to_string();
        for sentinel in [sentinel_key, sentinel_upstream_model, "upstream.invalid", &upstream.url()] {
            assert!(!catalog.contains(sentinel));
        }

        // Sync path
        let sync_job_id = submit_generate_image_job_with_env(
            env.clone(),
            None,
            &state,
            ImageJobInput {
                public_model_id: "studio-sync".to_string(),
                prompt: "sync apple".to_string(),
                aspect_ratio: "1:1".to_string(),
                resolution: "1K".to_string(),
                reference_images: vec![],
                output_scope: OutputScope::Project {
                    project_id: "proj-e2e".to_string(),
                },
                transparent_background: true,
                extra_params: None,
            },
        )
        .await
        .unwrap();

        let sync_job = loop {
            let job = get_generate_image_job_with_env(
                env.clone(),
                None,
                &state,
                sync_job_id.clone(),
                false,
            )
            .await
            .unwrap();
            if job.status != "running" {
                break job;
            }
            tokio::task::yield_now().await;
        };
        assert_eq!(sync_job.status, "succeeded");
        let sync_path = PathBuf::from(sync_job.local_path.as_ref().unwrap());
        assert!(sync_path.is_file());
        let sync_name = sync_path.file_name().unwrap().to_str().unwrap();
        assert!(sync_name.starts_with("luminae_studio-sync_"));
        assert!(!sync_name.contains(sentinel_upstream_model));

        // Async path
        let async_job_id = submit_generate_image_job_with_env(
            env.clone(),
            None,
            &state,
            ImageJobInput {
                public_model_id: "studio-async".to_string(),
                prompt: "async apple".to_string(),
                aspect_ratio: "1:1".to_string(),
                resolution: "1K".to_string(),
                reference_images: vec![],
                output_scope: OutputScope::Project {
                    project_id: "proj-e2e".to_string(),
                },
                transparent_background: false,
                extra_params: None,
            },
        )
        .await
        .unwrap();

        let async_job = get_generate_image_job_with_env(
            env.clone(),
            None,
            &state,
            async_job_id,
            false,
        )
        .await
        .unwrap();
        assert_eq!(async_job.status, "succeeded");
        let async_path = PathBuf::from(async_job.local_path.as_ref().unwrap());
        assert!(async_path.is_file());
        let async_bytes = std::fs::read(&async_path).unwrap();
        assert!(!async_bytes.windows(4).any(|w| w == b"tEXt" || w == b"iTXt" || w == b"eXIf"));
        assert_eq!(
            image::load_from_memory(&async_bytes).unwrap().to_rgba8(),
            expected_pixels
        );

        // Check PublicJob JSON has zero leaks
        for job in [&sync_job, &async_job] {
            let job_json = serde_json::to_string(job).unwrap();
            for forbidden in [
                sentinel_key,
                "upstream.invalid",
                sentinel_task_prefix,
                sentinel_upstream_model,
            ] {
                assert!(
                    !job_json.contains(forbidden),
                    "PublicJob leaked {forbidden}: {job_json}"
                );
            }
        }
    }
    .with_subscriber(subscriber)
    .await;

    // Byte-scan SQLite DB + WAL + captured tracing logs
    let db_bytes = std::fs::read(&env.db_path).unwrap_or_default();
    let wal_path = PathBuf::from(format!("{}-wal", env.db_path.display()));
    let wal_bytes = std::fs::read(&wal_path).unwrap_or_default();
    let log_bytes = capture.buf.lock().unwrap().clone();

    for (label, haystack) in [
        ("sqlite db", db_bytes.as_slice()),
        ("sqlite wal", wal_bytes.as_slice()),
        ("tracing logs", log_bytes.as_slice()),
    ] {
        for forbidden in [
            sentinel_key,
            "upstream.invalid",
            sentinel_task_prefix,
            sentinel_upstream_model,
        ] {
            assert!(
                !contains_bytes(haystack, forbidden.as_bytes()),
                "{label} unexpectedly contained forbidden marker {forbidden}"
            );
        }
    }

    let _ = std::fs::remove_dir_all(&root);
}
