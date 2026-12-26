use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{fs, path::Path, process::Command, time::Duration};

use image::{DynamicImage, GenericImageView, ImageFormat, RgbaImage, RgbImage};
use mockito::{Matcher, Mock, Server};
use serde_json::{json, Value};
use uuid::Uuid;

const JOBS: &str = "/api/v1/client/relay-jobs";
const KEY: &str = "test-key-SENTINEL-b9d30c";
const MOCK_HOST: &str = "upstream.invalid";

struct Fixture {
    env: JobRuntimeEnv,
    server: mockito::ServerGuard,
    state: ManagedState,
}

impl Fixture {
    async fn new() -> Self {
        let root = std::env::temp_dir().join(format!("lumina-relay-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let server = Server::new_async().await;
        let state = ManagedState::with_base_url(server.url());
        let env = JobRuntimeEnv {
            db_path: root.join("projects.db"),
            temp_dir: root.join("temp"),
            app_data_dir: root,
            sync_timeout: Duration::from_secs(5),
            async_timeout: Duration::from_secs(5),
        };
        Self { env, server, state }
    }

    async fn login(&mut self, user: &str) {
        login(&mut self.server, &self.state, user).await;
    }

    async fn queued(&mut self, task: &str) -> String {
        let id = Uuid::new_v4().to_string();
        let mock = self.server.mock("POST", JOBS)
            .match_body(Matcher::PartialJson(json!({"task": task})))
            .with_status(202)
            .with_body(json!({"job_id": id, "status": "queued"}).to_string())
            .create_async().await;
        let result = if task == "model3d_split" {
            submit_split(&self.env, &self.state, serde_json::from_value(json!({
                "project_id": "p", "public_model_id": "studio", "client_request_id": Uuid::new_v4().to_string(),
                "source_job_id": Uuid::new_v4().to_string()
            })).unwrap()).await
        } else {
            assert_eq!(task, "model3d_generate");
            submit_model(&self.env, &self.state, model_request()).await
        }.unwrap();
        mock.assert_async().await;
        assert_eq!(result.status, RelayStatus::Running);
        assert_eq!(result.job_id, id);
        id
    }

    async fn result(&mut self, id: &str, task: &str, files: Vec<Value>) -> Mock {
        self.server.mock("GET", format!("{JOBS}/{id}").as_str())
            .with_status(200)
            .with_body(json!({"job_id": id, "task": task, "status": "succeeded", "files": files}).to_string())
            .create_async().await
    }

    fn project(&self) -> PathBuf {
        self.env.app_data_dir.join("projects/p")
    }

    fn assert_no_outputs(&self) {
        let project = self.project();
        if project.exists() {
            assert!(fs::read_dir(project).unwrap().all(|entry| entry.unwrap().file_name() == "outputs"));
        }
        for dir in ["outputs/models", "outputs/images"] {
            let path = self.project().join(dir);
            assert!(!path.exists() || fs::read_dir(path).unwrap().next().is_none());
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.env.app_data_dir).unwrap();
    }
}

async fn login(server: &mut Server, state: &ManagedState, user: &str) {
    let mock = server.mock("POST", "/api/v1/client/auth/login")
        .match_body(Matcher::PartialJson(json!({"username": user})))
        .with_body(tokens(user, user).to_string())
        .create_async().await;
    state.login(user, "password").await.unwrap();
    mock.assert_async().await;
    mock.remove_async().await;
}

fn tokens(user: &str, access: &str) -> Value {
    json!({"access_token": access, "refresh_token": "refresh",
        "account": {"user_id": user, "username": user, "display_name": user, "enterprise_name": "Studio",
        "must_change_password": false}})
}

fn model_request() -> SubmitModel3dJobRequest {
    serde_json::from_value(json!({
        "project_id": "p", "public_model_id": "studio", "client_request_id": Uuid::new_v4().to_string(),
        "prompt": "A sculpture", "style": "sculpture",
        "params": {"generate_type":"textured", "face_count":500000, "face_strict":true,
        "pbr":true, "tex_resolution":"4k", "tex_format":"png", "seamless":true,
        "keep_lighting":false, "ao_strength":0, "model_format":"glb"}
    })).unwrap()
}

fn png_with_metadata() -> Vec<u8> {
    let mut buf = Vec::new();
    let mut enc = png::Encoder::new(&mut buf, 128, 128);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.add_text_chunk("Comment".into(), format!("{KEY} {MOCK_HOST}")).unwrap();
    let mut writer = enc.write_header().unwrap();
    writer.write_chunk(png::chunk::eXIf, KEY.as_bytes()).unwrap();
    writer.write_chunk(png::chunk::iCCP, MOCK_HOST.as_bytes()).unwrap();
    writer.write_image_data(&vec![255; 128 * 128 * 4]).unwrap();
    writer.finish().unwrap();
    buf
}

fn result_file(role: &str, format: &str, index: Option<u32>, url: &str) -> Value {
    json!({"role":role,"format":format,"index":index,"download_url":url,"expires_at":"2099-01-01T00:00:00Z"})
}

#[tokio::test]
async fn catalog_preserves_legacy_route_and_all_relay_options() {
    let mut f = Fixture::new().await;
    f.login("alice").await;
    let opts = json!({"inputs":["text","image","multiview"],"generate_types":["textured","geometry"],
        "face_count":{"min":1000,"max":2000000,"default":500000},"styles":["cartoon"],
        "tex_resolutions":["2k","4k","8k"],"tex_formats":["png","jpeg","webp"],
        "model_formats":["glb","obj","fbx","stl","usdz"],"max_outputs":3});
    let image_opts = json!({"aspect_ratios":["1:1"],"resolutions":["2K"],"default_aspect_ratio":null,"default_resolution":"2K"});
    let cfg = f.server.mock("GET", "/api/v1/client/runtime-config?adapters=openai_image,openai_image_async,gemini_image,openai_chat,relay,relay_video")
        .with_body(json!({"models":[
            {"public_model_id":"image","display_name":"Image","capability":"image","options":image_opts,
             "route":{"revision":"r1","adapter_type":"openai_image","base_url":format!("https://{MOCK_HOST}/v1"),
             "auth_type":"bearer","api_key":KEY,"upstream_model_id":"upstream-model"}},
            {"public_model_id":"studio","display_name":"Studio","capability":"model3d","delivery":"relay","options":opts},
            {"public_model_id":"split","display_name":"Split","capability":"model3d_split","delivery":"relay","options":{}},
            {"public_model_id":"matting","display_name":"Matting","capability":"image_matting","delivery":"relay","options":{}}
        ]}).to_string()).create_async().await;
    let catalog = serde_json::to_value(f.state.catalog().await.unwrap()).unwrap();
    assert_eq!(catalog[0], json!({"public_model_id":"image","display_name":"Image","capability":"image","sort_order":0,
        "supports_edit":null,"max_reference_images":null,"supports_vision":null,"supports_tools":null,
        "reasoning_efforts":null,"options":image_opts}));
    assert_eq!(catalog[1]["options"], opts);
    assert_eq!(catalog[2]["options"], json!({}));
    assert_eq!(catalog[3]["options"], json!({}));
    let route = f.state.route("image").await.unwrap().route;
    assert_eq!(route.revision, "r1");
    assert_eq!(route.api_key.expose(), KEY);
    assert_eq!(f.state.route("studio").await.unwrap_err().code, ManagedErrorCode::ModelUnavailable);
    assert!(!catalog.to_string().contains(KEY));
    assert!(!catalog.to_string().contains(MOCK_HOST));
    cfg.assert_async().await;
}

#[tokio::test]
async fn preprocessing_bounds_dimensions_and_bytes_and_preserves_alpha() {
    let f = Fixture::new().await;
    let path = f.env.app_data_dir.join("view");
    let mut random = 0x13cc23adu32;
    let noise = RgbaImage::from_fn(4096, 4096, |_, _| {
        random ^= random << 13;
        random ^= random >> 17;
        random ^= random << 5;
        image::Rgba(random.to_le_bytes())
    });
    let mut cases = vec![
        (DynamicImage::ImageRgba8(noise), ImageFormat::Png, false, true),
        (DynamicImage::ImageRgb8(RgbImage::new(6000, 4000)), ImageFormat::Jpeg, false, false),
        (DynamicImage::new_rgba8(512, 256), ImageFormat::WebP, true, true),
    ];
    for width in [128, 256, 1023, 4097] {
        cases.push((DynamicImage::new_rgb8(width, 193), ImageFormat::Png, false, false));
    }
    for (image, format, multi, alpha) in cases {
        image.save_with_format(&path, format).unwrap();
        let original = fs::metadata(&path).unwrap().len();
        if image.width() == 4096 {
            assert!(original > 4_200_000);
        }
        let encoded = prepare_image(path.to_str().unwrap(), multi).unwrap();
        let bytes = STANDARD.decode(encoded.data).unwrap();
        let decoded = image::load_from_memory(&bytes).unwrap();
        let (w, h) = decoded.dimensions();
        assert!(bytes.len() <= 4_200_000 && w.max(h) <= 4096 && w.min(h) >= 128);
        assert_eq!(decoded.color().has_alpha(), alpha);
        if multi {
            assert_eq!(encoded.mime, "image/png");
            assert_eq!(image::guess_format(&bytes).unwrap(), ImageFormat::Png);
        }
    }
    DynamicImage::new_rgb8(5000, 130).save_with_format(&path, ImageFormat::Jpeg).unwrap();
    assert_eq!(prepare_image(path.to_str().unwrap(), false).unwrap_err().code, ManagedErrorCode::InvalidInput);
}

#[tokio::test]
async fn submission_body_timeout_refresh_replay_and_forbidden() {
    use crate::managed::control_plane::ControlPlaneClient;
    use reqwest::Method;
    let mut f = Fixture::new().await;
    f.login("alice").await;
    let req = model_request();
    let body = json!({"client_request_id":req.client_request_id,"public_model_id":"studio",
        "task":"model3d_generate","input":{"prompt":"A sculpture","style":"sculpture"},
        "params":{"generate_type":"textured","face_count":500000,"face_strict":true,"pbr":true,
        "tex_resolution":"4k","tex_format":"png","seamless":true,"keep_lighting":false,
        "ao_strength":0.0,"model_format":"glb"}});
    let unauthorized = f.server.mock("POST", JOBS).match_header("authorization","Bearer alice")
        .match_body(Matcher::Json(body.clone())).with_status(401).create_async().await;
    let refresh = f.server.mock("POST", "/api/v1/client/auth/refresh")
        .match_body(Matcher::Json(json!({"refresh_token":"refresh"})))
        .with_body(tokens("alice", "fresh").to_string()).create_async().await;
    let id = Uuid::new_v4();
    let replay = f.server.mock("POST", JOBS).match_header("authorization","Bearer fresh")
        .match_body(Matcher::Json(body.clone())).with_status(202)
        .with_body(json!({"job_id":id.to_string(),"status":"queued"}).to_string()).create_async().await;
    let client = ControlPlaneClient::new(f.server.url());
    let request = client.relay_request(Method::POST, None, &crate::managed::Secret::new("fresh"), Some(&body))
        .unwrap().build().unwrap();
    assert_eq!(request.timeout(), Some(&Duration::from_secs(120)));
    assert_eq!(submit_model(&f.env, &f.state, req).await.unwrap().job_id, id.to_string());
    unauthorized.assert_async().await;
    refresh.assert_async().await;
    replay.assert_async().await;
    let front = f.env.app_data_dir.join("front.webp");
    let back = f.env.app_data_dir.join("back.png");
    let solid = DynamicImage::new_rgba8(128, 128);
    solid.save_with_format(&front, ImageFormat::WebP).unwrap();
    solid.save_with_format(&back, ImageFormat::Png).unwrap();
    let png = STANDARD.encode(fs::read(&back).unwrap());
    let mut req = model_request();
    req.prompt = None;
    req.style = None;
    req.views = Some([(View3d::Front, front.to_str().unwrap().into()), (View3d::Back, back.to_str().unwrap().into())].into());
    let views_job = Uuid::new_v4().to_string();
    let views = f.server.mock("POST", JOBS).match_header("authorization", "Bearer fresh")
        .match_body(Matcher::Json(json!({
            "client_request_id":req.client_request_id, "public_model_id":"studio", "task":"model3d_generate",
            "input":{"views":{"front":{"mime":"image/png","data":png},"back":{"mime":"image/png","data":png}}},
            "params":body["params"]
        }))).with_status(202).with_body(json!({"job_id":views_job,"status":"queued"}).to_string())
        .create_async().await;
    assert_eq!(submit_model(&f.env,&f.state,req).await.unwrap().job_id, views_job);
    views.assert_async().await;
    let request_id = Uuid::new_v4().to_string();
    let forbidden = f.server.mock("POST", JOBS).match_header("authorization","Bearer fresh")
        .match_body(Matcher::Json(json!({"client_request_id":request_id,"public_model_id":"split",
            "task":"model3d_split","input":{"source_job_id":id.to_string()}})))
        .with_status(403).with_body(json!({"error":{"code":"account_disabled","message":KEY}}).to_string())
        .create_async().await;
    let error = submit_split(&f.env, &f.state, SubmitModel3dSplitJobRequest {
        client_request_id: request_id, public_model_id: "split".into(), project_id: "p".into(), source_job_id: id.to_string()
    }).await.unwrap_err();
    assert_eq!(error.code, ManagedErrorCode::AccountDisabled);
    assert_eq!(f.state.session(), None);
    forbidden.assert_async().await;
}

#[tokio::test]
async fn outputs_use_white_label_names_strip_png_metadata_and_accept_large_models() {
    let mut f = Fixture::new().await;
    f.login("alice").await;
    let id = f.queued("model3d_generate").await;
    let big = f.server.mock("GET", "/big").with_chunked_body(|w| {
        let block = [0u8; 32 * 1024];
        for _ in 0..51 * 32 { w.write_all(&block)?; }
        Ok(())
    }).create_async().await;
    let zip = f.server.mock("GET", "/obj").with_body("the zip bytes").create_async().await;
    let preview = f.server.mock("GET", "/preview").with_body(png_with_metadata()).expect(2).create_async().await;
    let url = f.server.url();
    let get = f.result(&id,"model3d_generate", vec![
        result_file("model","glb",None,&format!("{url}/big")),
        result_file("model","obj_zip",None,&format!("{url}/obj")),
        result_file("preview","png",None,&format!("{url}/preview")),
    ]).await;
    let files = poll(&f.env, &f.state, id).await.unwrap().result.unwrap().files;
    assert!(Path::new(&files[0].path).starts_with(f.project().join("outputs/models")));
    assert_eq!(fs::metadata(&files[0].path).unwrap().len(), 51 * 1024 * 1024);
    assert!(files[0].path.ends_with(".glb"));
    assert!(Path::new(&files[1].path).starts_with(f.project().join("outputs/models")));
    assert!(files[1].path.ends_with(".zip"));
    assert_clean_png(&f, &files[2]);

    let part_id = f.queued("model3d_split").await;
    let part = f.server.mock("GET", "/part").with_body("part").create_async().await;
    let get_parts = f.result(&part_id,"model3d_split", vec![
        result_file("part","glb",Some(0),&format!("{url}/part"))
    ]).await;
    let files = poll(&f.env, &f.state, part_id).await.unwrap().result.unwrap().files;
    assert!(Path::new(&files[0].path).starts_with(f.project().join("outputs/models")));
    assert!(files[0].path.ends_with("-part-1.glb"));
    assert_eq!(files[0].index, Some(0));

    let input = f.env.app_data_dir.join("input.png");
    fs::write(&input, png_with_metadata()).unwrap();
    let matting_id = Uuid::new_v4().to_string();
    let request_id = Uuid::new_v4().to_string();
    let matting = f.server.mock("POST", JOBS)
        .match_body(Matcher::Json(json!({"client_request_id":request_id,"public_model_id":"matting",
            "task":"image_matting","input":{"image":{"mime":"image/png","data":STANDARD.encode(png_with_metadata())}}})))
        .with_status(202).with_body(json!({"job_id":matting_id,"status":"queued"}).to_string()).create_async().await;
    let matting_job = submit_matting(&f.env, &f.state, SubmitImageMattingJobRequest {
        image_path: input.to_str().unwrap().into(), public_model_id:"matting".into(), project_id:"p".into(),
        client_request_id:request_id
    }).await.unwrap();
    let get_matting = f.result(&matting_job.job_id,"image_matting", vec![
        result_file("image","png",None,&format!("{url}/preview"))
    ]).await;
    let files = poll(&f.env, &f.state, matting_job.job_id).await.unwrap().result.unwrap().files;
    assert_clean_png(&f, &files[0]);
    for mock in [big, zip, preview, get, part, get_parts, matting, get_matting] {
        mock.assert_async().await;
    }
}

fn assert_clean_png(f: &Fixture, file: &PublicRelayFile) {
    assert!(Path::new(&file.path).starts_with(f.project().join("outputs/images")));
    let bytes = fs::read(&file.path).unwrap();
    for forbidden in [b"eXIf", b"iCCP", b"tEXt"] {
        assert!(!bytes.windows(4).any(|chunk| chunk == forbidden));
    }
    assert_eq!(image::load_from_memory(&bytes).unwrap().dimensions(), (128,128));
}

#[tokio::test]
async fn second_download_discards_batch_on_logout_switch_and_cancel() {
    for interruption in ["logout", "switch", "cancel"] {
        let mut f = Fixture::new().await;
        f.login("alice").await;
        let id = f.queued("model3d_generate").await;
        let first = f.server.mock("GET", "/one").with_body("first").create_async().await;
        let mut download = Server::new_async().await;
        let (entered, ready) = tokio::sync::oneshot::channel();
        let entered = std::sync::Mutex::new(Some(entered));
        let (release, wait) = std::sync::mpsc::channel();
        let wait = std::sync::Mutex::new(wait);
        let second = download.mock("GET", "/two").with_chunked_body(move |writer| {
            entered.lock().unwrap().take().unwrap().send(()).unwrap();
            wait.lock().unwrap().recv().unwrap();
            writer.write_all(b"second")
        }).create_async().await;
        let files = vec![result_file("model","glb",None,&format!("{}/one",f.server.url())),
            result_file("model","fbx",None,&format!("{}/two",download.url()))];
        let get = f.result(&id,"model3d_generate",files).await;
        let pending = poll(&f.env, &f.state, id.clone());
        let interrupt = async {
            ready.await.unwrap();
            match interruption {
                "logout" => {
                    let logout = f.server.mock("POST", "/api/v1/client/auth/logout").with_status(204).create_async().await;
                    f.state.logout().await.unwrap();
                    logout.assert_async().await;
                }
                "switch" => login(&mut f.server,&f.state,"bob").await,
                "cancel" => {
                    let cancel_mock = f.server.mock("POST", format!("{JOBS}/{id}/cancel").as_str())
                        .with_status(204).create_async().await;
                    cancel(&f.env,&f.state,id.clone()).await.unwrap();
                    cancel_mock.assert_async().await;
                }
                _ => unreachable!(),
            }
            release.send(()).unwrap();
        };
        let (result, ()) = tokio::join!(pending, interrupt);
        if interruption == "cancel" {
            assert_eq!(result.unwrap().status, RelayStatus::Cancelled);
        } else {
            assert_eq!(result.unwrap_err().code, ManagedErrorCode::AuthExpired);
        }
        get.assert_async().await;
        first.assert_async().await;
        second.assert_async().await;
        f.assert_no_outputs();
    }
}

#[tokio::test]
async fn repeated_concurrent_poll_downloads_once_and_other_account_cannot_read_or_change() {
    let mut f = Fixture::new().await;
    f.login("alice").await;
    let id = f.queued("model3d_generate").await;
    let asset = f.server.mock("GET", "/asset").with_body("glb").create_async().await;
    let files = vec![result_file("model","glb",None,&format!("{}/asset",f.server.url()))];
    let get = f.result(&id,"model3d_generate",files).await;
    let db = rusqlite::Connection::open(&f.env.db_path).unwrap();
    db.execute_batch("CREATE TABLE relay_updates (job_id TEXT);
        CREATE TRIGGER count_relay_updates AFTER UPDATE ON ai_generation_jobs BEGIN
            INSERT INTO relay_updates VALUES (NEW.job_id);
        END;").unwrap();
    let (a,b) = tokio::join!(poll(&f.env,&f.state,id.clone()),poll(&f.env,&f.state,id.clone()));
    let a = a.unwrap();
    assert_eq!(a, b.unwrap());
    assert_eq!(fs::read_dir(f.project().join("outputs/models")).unwrap().count(), 1);
    let updates: i64 = db.query_row("SELECT COUNT(*) FROM relay_updates WHERE job_id = ?1", [&id], |r|r.get(0)).unwrap();
    assert_eq!(updates, 1);
    let running = f.queued("model3d_generate").await;
    let query_running = f.server.mock("GET",format!("{JOBS}/{running}").as_str()).expect(0).create_async().await;
    f.login("bob").await;
    for other_accounts_job in [&id, &running] {
        assert_eq!(poll(&f.env,&f.state,other_accounts_job.clone()).await.unwrap_err().code, ManagedErrorCode::JobNotFound);
        assert_eq!(cancel(&f.env,&f.state,other_accounts_job.clone()).await.unwrap_err().code, ManagedErrorCode::JobNotFound);
    }
    let unchanged: i64 = db.query_row("SELECT COUNT(*) FROM relay_updates", [], |r|r.get(0)).unwrap();
    assert_eq!(unchanged, 1);
    query_running.assert_async().await;
    f.login("alice").await;
    assert_eq!(poll(&f.env,&f.state,id).await.unwrap(), a);
    get.assert_async().await;
    asset.assert_async().await;
}

#[tokio::test]
async fn restarted_relay_resumes_and_remote_not_found_finishes() {
    let mut f = Fixture::new().await;
    f.login("alice").await;
    let resumes = f.queued("model3d_generate").await;
    let missing = f.queued("model3d_generate").await;
    let restarted = ManagedState::with_base_url(f.server.url());
    login(&mut f.server, &restarted, "alice").await;
    let asset = f.server.mock("GET", "/asset").with_body("model").create_async().await;
    let files = vec![result_file("model","glb",None,&format!("{}/asset",f.server.url()))];
    let get = f.result(&resumes,"model3d_generate",files).await;
    let absent = f.server.mock("GET",format!("{JOBS}/{missing}").as_str()).with_status(404)
        .with_body(json!({"error":{"code":"job_not_found"}}).to_string()).create_async().await;
    let job = poll(&f.env,&restarted,resumes).await.unwrap();
    assert_eq!(job.status, RelayStatus::Succeeded);
    assert!(Path::new(&job.result.unwrap().files[0].path).exists());
    let job = poll(&f.env,&restarted,missing.clone()).await.unwrap();
    assert_eq!(job.status,RelayStatus::Failed);
    assert_eq!(job.error.as_ref().unwrap().code,ManagedErrorCode::JobNotFound);
    assert_eq!(poll(&f.env,&restarted,missing).await.unwrap(),job);
    for mock in [asset,get,absent] { mock.assert_async().await; }
}

#[tokio::test]
async fn store_zip_and_model_copy_accept_both_destinations() {
    let f = Fixture::new().await;
    let dir = &f.env.app_data_dir;
    let input = dir.join("source.glb");
    let second = dir.join("other.glb");
    fs::write(&input,b"first bytes").unwrap();
    fs::write(&second,b"other bytes").unwrap();
    for directory in [false,true] {
        let destination = |name: &str| if directory {
            ExportDestination::Directory {path:dir.to_str().unwrap().into(),file_name:name.into()}
        } else {
            ExportDestination::Path {path:dir.join(name).to_str().unwrap().into()}
        };
        let copied = export_model_file(ExportModelFileRequest {
            source_path:input.to_str().unwrap().into(),destination:destination("copy.glb")
        }).await.unwrap();
        assert_eq!(fs::read(&copied).unwrap(),b"first bytes");
        assert_eq!(Path::new(&copied).file_name().unwrap(),if directory {"copy-1.glb"} else {"copy.glb"});
        let zip = export_model_parts_zip(ExportModelPartsZipRequest {
            part_paths:[&input,&second].iter().map(|p|p.to_str().unwrap().to_string()).collect(),
            destination:destination("parts.zip")
        }).await.unwrap();
        assert_eq!(Path::new(&zip).file_name().unwrap(),if directory {"parts-1.zip"} else {"parts.zip"});
        let list = Command::new("unzip").args(["-l",&zip]).output().unwrap();
        assert!(list.status.success());
        let listing = String::from_utf8(list.stdout).unwrap();
        assert!(listing.contains("part-1.glb") && listing.contains("part-2.glb"));
        for (name, data) in [("part-1.glb",b"first bytes"),("part-2.glb",b"other bytes")] {
            let extracted = Command::new("unzip").args(["-p",&zip,name]).output().unwrap();
            assert!(extracted.status.success());
            assert_eq!(extracted.stdout,data);
        }
        let bytes = fs::read(zip).unwrap();
        assert_eq!(&bytes[8..10], &[0,0]); // STORE in the local header.
    }
}

#[tokio::test]
async fn failed_multifile_download_leaves_no_outputs_and_logs_no_urls() {
    use tracing::instrument::WithSubscriber;
    for failure in ["404", "timeout", "dns"] {
        let mut f = Fixture::new().await;
        f.login("alice").await;
        let id = f.queued("model3d_generate").await;
        let mut download = Server::new_async().await;
        let first = f.server.mock("GET", "/one").with_body("first").create_async().await;
        let path = format!("/second?secret={KEY}");
        let (release, wait) = std::sync::mpsc::channel();
        let wait = std::sync::Mutex::new(wait);
        let second = match failure {
            "404" => Some(download.mock("GET",path.as_str()).with_status(404).create_async().await),
            "timeout" => Some(download.mock("GET",path.as_str()).with_chunked_body(move |writer| {
                let _ = wait.lock().unwrap().recv();
                writer.write_all(b"late")
            }).create_async().await),
            _ => None,
        };
        let second_url = if failure == "dns" {
            format!("http://{MOCK_HOST}{path}")
        } else {
            format!("{}{path}",download.url())
        };
        let files = vec![result_file("model","glb",None,&format!("{}/one",f.server.url())),
            result_file("model","fbx",None,&second_url)];
        let get = f.result(&id,"model3d_generate",files).await;
        let (log, subscriber) = captured_log(&f);
        // The relay download budget is a fixed 300 s (see RELAY_FILE_DOWNLOAD_TIMEOUT);
        // this case needs a short one to observe a stalled stream.
        let job = poll_with_download(&f.env,&f.state,id, |url, _timeout| {
            let builder = || reqwest::Client::builder().no_proxy().dns_resolver(std::sync::Arc::new(FailedDns));
            download_http_bytes(url, None, "relay", Duration::from_millis(300), MAX_RELAY_BYTES, builder)
        }).with_subscriber(subscriber).await.unwrap();
        release.send(()).ok();
        assert_eq!(job.status,RelayStatus::Running);
        assert_eq!(job.recovery.unwrap().last_error.unwrap().code, ManagedErrorCode::DownloadFailed);
        first.assert_async().await;
        if let Some(second) = second { second.assert_async().await; }
        get.assert_async().await;
        f.assert_no_outputs();
        let logs = fs::read_to_string(log).unwrap();
        assert!(logs.contains("download_failed"), "{failure}");
        for candidate in [KEY, MOCK_HOST, &second_url, &download.url()] {
            assert!(!logs.contains(candidate), "{failure}");
        }
    }
}

#[tokio::test]
async fn relay_file_downloads_use_a_dedicated_timeout() {
    let mut f = Fixture::new().await;
    f.login("alice").await;
    let id = f.queued("model3d_generate").await;
    let one = f.server.mock("GET", "/one").with_body("glb bytes").create_async().await;
    let url = format!("{}/one", f.server.url());
    let get = f.result(&id, "model3d_generate", vec![result_file("model", "glb", None, &url)]).await;

    let seen = std::sync::Arc::new(std::sync::Mutex::new(None));
    let job = poll_with_download(&f.env, &f.state, id, |url, timeout| {
        let seen = seen.clone();
        async move {
            *seen.lock().unwrap() = Some(timeout);
            download_http_bytes(url, None, "relay", timeout, MAX_RELAY_BYTES, reqwest::Client::builder).await
        }
    }).await.unwrap();

    get.assert_async().await;
    one.assert_async().await;
    assert_eq!(job.status, RelayStatus::Succeeded);
    assert_eq!(*seen.lock().unwrap(), Some(Duration::from_secs(300)));
}

struct FailedDns;
impl reqwest::dns::Resolve for FailedDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        assert_eq!(name.as_str(), MOCK_HOST);
        Box::pin(async { Err(std::io::Error::new(std::io::ErrorKind::NotFound, "mock DNS lookup failed").into()) })
    }
}

fn captured_log(f: &Fixture) -> (PathBuf, impl tracing::Subscriber + Send + Sync) {
    let log = f.env.app_data_dir.join("lumina.log");
    let writer = fs::File::create(&log).unwrap();
    use tracing_subscriber::{layer::SubscriberExt, Layer};
    let subscriber = tracing_subscriber::registry().with(
        tracing_subscriber::fmt::layer().without_time().with_ansi(false)
            .with_writer(std::sync::Mutex::new(writer))
            .with_filter(crate::upstream_transport_log_filter())
    );
    (log, subscriber)
}

#[tokio::test]
async fn white_label_scan_covers_active_sqlite_wal_logs_and_outputs() {
    use tracing::instrument::WithSubscriber;
    let mut f = Fixture::new().await;
    f.login("alice").await;
    let id = f.queued("model3d_generate").await;
    let mut conn = rusqlite::Connection::open(&f.env.db_path).unwrap();
    let tx = conn.transaction().unwrap();
    let kind: String = tx.query_row(
        "SELECT job_kind FROM ai_generation_jobs WHERE job_id = ?1", [&id], |r|r.get(0)
    ).unwrap();
    assert_eq!(kind,"relay");
    let preview = f.server.mock("GET", Matcher::Regex("^/proof.*".into()))
        .with_body(png_with_metadata()).create_async().await;
    let url = format!("{}/proof?key={KEY}&host={MOCK_HOST}",f.server.url());
    let get = f.result(&id,"model3d_generate",vec![result_file("preview","png",None,&url)]).await;
    let (log, subscriber) = captured_log(&f);
    let dispatch = tracing::Dispatch::new(subscriber);
    tracing::dispatcher::with_default(&dispatch, || {
        tracing::debug!(target: "reqwest::connect", %url, "transport diagnostic");
        tracing::debug!(target: "hyper_util::client", host = MOCK_HOST, "transport diagnostic");
        tracing::info!("relay fixture reached output publication");
    });
    let job = poll(&f.env,&f.state,id.clone()).with_subscriber(dispatch).await.unwrap();
    assert_eq!(job.status,RelayStatus::Succeeded);
    assert!(!serde_json::to_string(&job).unwrap().contains(MOCK_HOST));
    let old_status: String = tx.query_row(
        "SELECT status FROM ai_generation_jobs WHERE job_id = ?1", [&id], |r|r.get(0)
    ).unwrap();
    assert_eq!(old_status,"running"); // Snapshot is still active after the writer commits.
    assert!(fs::read_to_string(&log).unwrap().contains("relay fixture reached output publication"));
    let wal = f.env.db_path.with_extension("db-wal");
    assert!(fs::metadata(&wal).unwrap().len() > 32);
    let names = f.env.app_data_dir.join("output-names.txt");
    let outputs = f.project().join("outputs");
    fn append_names(dir: &Path, contents: &mut String) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            contents.push_str(path.file_name().unwrap().to_str().unwrap());
            contents.push('\n');
            if path.is_dir() { append_names(&path, contents); }
        }
    }
    let mut output_names = String::new();
    append_names(&outputs, &mut output_names);
    assert!(output_names.contains(".png"));
    fs::write(&names, output_names).unwrap();
    let output = Command::new("node")
        .arg("../scripts/check-white-label.mjs").arg("--no-allowlist")
        .args([&f.env.db_path,&wal,&log,&outputs,&names])
        .env("WHITE_LABEL_EXTRA_TERMS", f.server.socket_address().ip().to_string())
        .output().unwrap();
    assert!(output.status.success(),"{}",String::from_utf8_lossy(&output.stderr));
    print!("Active reader still sees running; WAL has frames. {}",String::from_utf8_lossy(&output.stdout));
    tx.commit().unwrap();
    preview.assert_async().await;
    get.assert_async().await;
}

#[test]
fn error_codes_roundtrip_in_rust_ts_and_both_locales() {
    let codes = ["input_too_large", "queue_full", "source_expired", "source_not_found",
        "upstream_rejected", "upstream_failed", "upstream_unavailable", "job_not_found"];
    for code in codes {
        let error: ManagedError = serde_json::from_value(json!({"code":code,"retryable":true})).unwrap();
        assert_eq!(error.code.as_str(),code);
        assert_eq!(serde_json::to_value(error).unwrap(),json!({"code":code,"retryable":true}));
    }
    let output = Command::new("node").current_dir("..").arg("-e").arg(r#"
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const ts = require('typescript');
        const source = fs.readFileSync('src/commands/managed.ts', 'utf8');
        const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } });
        const managed = {};
        new Function('require', 'exports', outputText)(() => ({}), managed);
        for (const code of JSON.parse(process.argv[1])) {
            assert.deepEqual(managed.extractManagedError(JSON.stringify({ code, retryable: true })), { code, retryable: true });
            for (const locale of ['zh', 'en']) {
                const text = require('./src/i18n/locales/' + locale + '.json').managed.error[code];
                assert.ok(typeof text === 'string' && text.trim(), locale + '.' + code);
            }
        }
    "#).arg(serde_json::to_string(&codes).unwrap()).output().unwrap();
    assert!(output.status.success(),"{}",String::from_utf8_lossy(&output.stderr));
}
