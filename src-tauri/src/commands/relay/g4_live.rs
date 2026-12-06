//! G4 真实链路联调驱动（`#[ignore]`，只有显式提供环境变量时才运行）。
//!
//! 独立测试者探针：不读取实现者测试，只用 crate 内可见的真实链路
//! `submit_model` → `poll`（含 relay-files 下载与落盘）。做法沿用 G3：
//! 临时目录 + `ManagedState::with_base_url` + `JobRuntimeEnv` 字面量。
//!
//! 环境变量（全部运行时注入）：
//! - `G4_CONTROL_PLANE_URL`：本地 tranapi（**直连**，不夹响应代理，避免遮蔽真实链路）
//! - `G4_USERNAME` / `G4_PASSWORD`：员工账号
//! - `G4_ASSET_DIR`：`scripts/g3-multiview.py` 生成的夹具图目录
//! - `G4_WORK_DIR`：临时 app 数据目录（产物、日志留在这里供扫描）
//! - `G4_PUBLIC_MODEL3D`：白标模型 ID（默认 `studio-3d`）

use super::*;
use crate::commands::ai::{open_db_at, JobRuntimeEnv};
use crate::managed::ManagedState;
use sha2::{Digest, Sha256};
use std::sync::Once;
use std::time::Instant;

const POLL_INTERVAL: Duration = Duration::from_secs(5);
/// 卡片的单任务等待上限：20 分钟。
const JOB_TIMEOUT: Duration = Duration::from_secs(1200);

fn env_var(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn require_env(name: &str) -> String {
    env_var(name).unwrap_or_else(|| panic!("G4 live driver requires env {name}"))
}

fn init_log(work: &Path) {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let dir = work.join("logs");
        if fs::create_dir_all(&dir).is_err() {
            return;
        }
        let appender = tracing_appender::rolling::never(&dir, "lumina.log");
        let _ = tracing_subscriber::fmt()
            .with_writer(appender)
            .with_ansi(false)
            .with_env_filter(tracing_subscriber::EnvFilter::new("info"))
            .try_init();
    });
}

struct Live {
    env: JobRuntimeEnv,
    state: ManagedState,
    work: PathBuf,
    assets: PathBuf,
    project_id: String,
}

impl Live {
    async fn new() -> Self {
        let work = PathBuf::from(require_env("G4_WORK_DIR"));
        let assets = PathBuf::from(require_env("G4_ASSET_DIR"));
        init_log(&work);
        let project_id = env_var("G4_PROJECT_ID").unwrap_or_else(|| "g4probe".to_string());
        let env = JobRuntimeEnv {
            db_path: work.join("projects.db"),
            app_data_dir: work.clone(),
            temp_dir: work.join("temp"),
            sync_timeout: Duration::from_secs(60),
            async_timeout: Duration::from_secs(600),
        };
        fs::create_dir_all(&env.app_data_dir).expect("create work dir");
        fs::create_dir_all(&env.temp_dir).expect("create temp dir");
        let project = env.app_data_dir.join("projects").join(&project_id);
        fs::create_dir_all(project.join("outputs/models")).expect("create project outputs");
        fs::create_dir_all(project.join("outputs/images")).expect("create project images dir");

        let state = ManagedState::with_base_url(require_env("G4_CONTROL_PLANE_URL"));
        state
            .login(&require_env("G4_USERNAME"), &require_env("G4_PASSWORD"))
            .await
            .unwrap_or_else(|error| panic!("login failed: {}", error.code.as_str()));
        Self { env, state, work, assets, project_id }
    }

    fn project_dir(&self) -> PathBuf {
        self.env.app_data_dir.join("projects").join(&self.project_id)
    }

    fn asset(&self, relative: &str) -> String {
        self.assets.join(relative).to_string_lossy().into_owned()
    }

    fn public_model(&self) -> String {
        env_var("G4_PUBLIC_MODEL3D").unwrap_or_else(|| "studio-3d".to_string())
    }

    async fn submit_model(&self, request: Value) -> Result<PublicRelayJob, ManagedError> {
        let request: SubmitModel3dJobRequest = serde_json::from_value(request).expect("valid model request");
        submit_model(&self.env, &self.state, request).await
    }

    /// 轮询到终态；可重试错误按 5s 退避，上限 6 次，其它错误直接失败。
    async fn wait_job(&self, job_id: &str) -> (PublicRelayJob, f64) {
        let started = Instant::now();
        let mut retries = 0u32;
        loop {
            match poll(&self.env, &self.state, job_id.to_string()).await {
                Ok(job) => {
                    if job.status != RelayStatus::Running {
                        return (job, started.elapsed().as_secs_f64());
                    }
                }
                Err(error) if error.retryable && retries < 6 => {
                    retries += 1;
                    tracing::warn!(code = error.code.as_str(), "g4 poll retry");
                }
                Err(error) => panic!("poll failed: {}", error.code.as_str()),
            }
            assert!(
                started.elapsed() < JOB_TIMEOUT,
                "job {job_id} did not finish within {}s",
                JOB_TIMEOUT.as_secs()
            );
            tokio::time::sleep(POLL_INTERVAL).await;
        }
    }

    fn write_report(&self, name: &str, report: &Value) {
        let path = self.work.join(format!("report-{name}.json"));
        fs::write(&path, serde_json::to_vec_pretty(report).unwrap()).expect("write report");
        println!("G4_REPORT {} {}", name, serde_json::to_string(report).unwrap());
    }

    fn check_outputs(&self, job: &PublicRelayJob) -> Vec<Value> {
        let project = self.project_dir();
        let mut checked = Vec::new();
        for file in job.result.as_ref().map(|result| result.files.clone()).unwrap_or_default() {
            let path = PathBuf::from(&file.path);
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            assert!(
                path.starts_with(project.join("outputs")),
                "file outside project outputs: {}",
                file.path
            );
            assert!(
                name.starts_with("model-") && !name.contains("hy-3d"),
                "non-white-label filename: {name}"
            );
            let bytes = fs::read(&path).unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
            let digest = Sha256::digest(&bytes);
            let mut entry = json!({
                "role": file.role,
                "format": file.format,
                "index": file.index,
                "name": name,
                "bytes": bytes.len(),
                "sha256": format!("{digest:x}"),
            });
            match file.role {
                RelayFileRole::Model | RelayFileRole::Part => {
                    assert!(entry["name"].as_str().unwrap().ends_with(".glb")
                        || entry["name"].as_str().unwrap().ends_with(".stl"),
                        "unexpected model extension: {name}");
                    if name.ends_with(".glb") {
                        entry["glb"] = glb_summary(&bytes);
                    } else if name.ends_with(".stl") {
                        entry["stl"] = stl_summary(&bytes);
                    }
                }
                RelayFileRole::Preview | RelayFileRole::Image => {
                    assert!(name.ends_with(".png"), "preview must be png: {name}");
                    let metadata = png_metadata_chunks(&bytes);
                    assert!(metadata.is_empty(), "PNG metadata in {name}: {metadata:?}");
                    entry["png_metadata"] = json!(metadata);
                }
            }
            checked.push(entry);
        }
        checked
    }

    fn report(&self, case: &str, job: &PublicRelayJob, elapsed: f64, extra: Value) -> Value {
        json!({
            "case": case,
            "job_id": job.job_id,
            "task": job.task,
            "status": job.status,
            "error": job.error,
            "elapsed_s": (elapsed * 10.0).round() / 10.0,
            "files": self.check_outputs(job),
            "extra": extra,
        })
    }
}

/// 只读 GLB 容器结构：魔数、JSON 块、mesh/accessor 数量（不依赖 three）。
fn glb_summary(bytes: &[u8]) -> Value {
    assert!(bytes.len() >= 12, "GLB too short");
    assert_eq!(&bytes[..4], b"glTF", "GLB magic");
    let version = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
    let declared = u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize;
    let mut at = 12usize;
    let mut json_chunk: Option<&[u8]> = None;
    let mut bin_len = 0usize;
    while at + 8 <= bytes.len() {
        let len = u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
        let kind = &bytes[at + 4..at + 8];
        let start = at + 8;
        assert!(start + len <= bytes.len(), "GLB chunk overflow");
        match kind {
            b"JSON" => json_chunk = Some(&bytes[start..start + len]),
            b"BIN\0" => bin_len = len,
            _ => {}
        }
        at = start + len;
    }
    let json: Value = serde_json::from_slice(json_chunk.expect("GLB JSON chunk"))
        .expect("GLB JSON chunk is valid JSON");
    json!({
        "magic": "glTF",
        "version": version,
        "declared_length": declared,
        "actual_length": bytes.len(),
        "bin_bytes": bin_len,
        "asset_version": json["asset"]["version"],
        "meshes": json["meshes"].as_array().map(|list| list.len()).unwrap_or(0),
        "accessors": json["accessors"].as_array().map(|list| list.len()).unwrap_or(0),
        "materials": json["materials"].as_array().map(|list| list.len()).unwrap_or(0),
        "images": json["images"].as_array().map(|list| list.len()).unwrap_or(0),
    })
}

/// 二进制 STL：80 字节头 + u32 三角形数 + 50 字节/三角形。
fn stl_summary(bytes: &[u8]) -> Value {
    assert!(bytes.len() >= 84, "STL too short");
    let count = u32::from_le_bytes(bytes[80..84].try_into().unwrap()) as usize;
    json!({
        "bytes": bytes.len(),
        "triangles": count,
        "expected_bytes": 84 + count * 50,
        "size_matches": bytes.len() == 84 + count * 50,
    })
}

/// PNG 里的元数据 chunk 类型（应为空）。
fn png_metadata_chunks(bytes: &[u8]) -> Vec<String> {
    let mut found = Vec::new();
    if bytes.len() < 8 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return vec!["<not-png>".to_string()];
    }
    let mut at = 8;
    while at + 8 <= bytes.len() {
        let len = u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
        let kind = &bytes[at + 4..at + 8];
        let name = String::from_utf8_lossy(kind).to_string();
        if matches!(name.as_str(), "tEXt" | "zTXt" | "iTXt" | "eXIf" | "iCCP" | "tIME") {
            found.push(name);
        }
        if kind == b"IEND" {
            break;
        }
        at += 12 + len;
    }
    found
}

fn params(generate_type: &str, face_count: u32, model_format: &str) -> Value {
    json!({
        "generate_type": generate_type,
        "face_count": face_count,
        "face_strict": false,
        "pbr": false,
        "tex_resolution": "4k",
        "tex_format": "png",
        "seamless": false,
        "keep_lighting": false,
        "ao_strength": 0.0,
        "model_format": model_format
    })
}

// ---------------------------------------------------------------------------
// 验收 1：单图 textured GLB 50k（提交 → 续查 → relay-files 下载 → 落盘）
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "live: needs G4_CONTROL_PLANE_URL/G4_USERNAME/G4_PASSWORD/G4_ASSET_DIR/G4_WORK_DIR"]
async fn live_g4_single_textured_glb() {
    let live = Live::new().await;
    let reused = env_var("G4_REUSE_JOB");
    let reused_job = reused.is_some();
    let submitted = live
        .submit_model(json!({
            "public_model_id": live.public_model(),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "views": {"front": live.asset("subject.png")},
            "params": {
                "generate_type": "textured",
                "face_count": 50000,
                "face_strict": false,
                "pbr": true,
                "tex_resolution": "2k",
                "tex_format": "png",
                "seamless": false,
                "keep_lighting": false,
                "ao_strength": 0.0,
                "model_format": "glb"
            }
        }))
        .await;
    let job_id = match reused {
        Some(id) => id,
        None => submitted
            .unwrap_or_else(|error| panic!("submit rejected: {}", error.code.as_str()))
            .job_id,
    };
    let (job, elapsed) = live.wait_job(&job_id).await;
    let report = live.report("single_textured_glb", &job, elapsed, json!({
        "face_count": 50000, "reused_job": reused_job
    }));
    live.write_report("single_textured_glb", &report);

    assert_eq!(job.status, RelayStatus::Succeeded, "{report}");
    let files = job.result.as_ref().map(|result| result.files.clone()).unwrap_or_default();
    let formats: Vec<String> = files.iter().map(|file| format!("{:?}", file.format)).collect();
    assert!(formats.contains(&"Glb".to_string()), "missing glb: {formats:?}");
    assert!(files.iter().any(|file| file.role == RelayFileRole::Preview), "missing preview");
    let glb = files.iter().find(|file| file.format == RelayFileFormat::Glb).unwrap();
    let summary = glb_summary(&fs::read(&glb.path).unwrap());
    assert!(summary["meshes"].as_u64().unwrap_or(0) > 0, "glb has no mesh: {summary}");
}

// ---------------------------------------------------------------------------
// 验收 2：多视图 geometry STL（正视 + 左 + 背）
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "live: needs G4_CONTROL_PLANE_URL/G4_USERNAME/G4_PASSWORD/G4_ASSET_DIR/G4_WORK_DIR"]
async fn live_g4_multiview_geometry_stl() {
    let live = Live::new().await;
    let job = live
        .submit_model(json!({
            "public_model_id": live.public_model(),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "views": {
                "front": live.asset("object/front.png"),
                "left": live.asset("object/left.png"),
                "back": live.asset("object/back.png")
            },
            "params": params("geometry", 50000, "stl")
        }))
        .await
        .unwrap_or_else(|error| panic!("submit rejected: {}", error.code.as_str()));
    let (job, elapsed) = live.wait_job(&job.job_id).await;
    let report = live.report("multiview_geometry_stl", &job, elapsed, json!({
        "views": ["front", "left", "back"], "model_format": "stl"
    }));
    live.write_report("multiview_geometry_stl", &report);

    assert_eq!(job.status, RelayStatus::Succeeded, "{report}");
    let files = job.result.as_ref().map(|result| result.files.clone()).unwrap_or_default();
    assert!(files.iter().any(|file| file.format == RelayFileFormat::Stl), "missing stl");
    let stl = files.iter().find(|file| file.format == RelayFileFormat::Stl).unwrap();
    let summary = stl_summary(&fs::read(&stl.path).unwrap());
    assert_eq!(summary["size_matches"], json!(true), "stl size mismatch: {summary}");
    assert!(summary["triangles"].as_u64().unwrap_or(0) > 0, "stl has no triangle: {summary}");
}

fn scan_bytes(buffer: &[u8], terms: &[String]) -> Vec<(usize, usize)> {
    let lower: Vec<u8> = buffer
        .iter()
        .map(|byte| if byte.is_ascii_uppercase() { byte + 32 } else { *byte })
        .collect();
    let mut hits = Vec::new();
    for (index, term) in terms.iter().enumerate() {
        let needle = term.as_bytes();
        if needle.is_empty() {
            continue;
        }
        let mut from = 0usize;
        while from + needle.len() <= lower.len() {
            let Some(offset) = lower[from..].windows(needle.len()).position(|window| window == needle) else { break };
            hits.push((index, from + offset));
            from += offset + 1;
        }
    }
    hits
}

fn walk_files(root: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk_files(&path, out);
        } else if path.is_file() {
            out.push(path);
        }
    }
}

/// 白标扫描：活跃读事务期间扫客户端 SQLite/WAL/日志/产物目录（禁词只在运行时注入）。
#[tokio::test]
#[ignore = "live: needs G4_WORK_DIR and G4_SCAN_TERMS"]
async fn live_g4_white_label_scan() {
    let live = Live::new().await;
    let terms: Vec<String> = require_env("G4_SCAN_TERMS")
        .split(',')
        .map(|term| term.trim().to_ascii_lowercase())
        .filter(|term| !term.is_empty())
        .collect();
    assert!(terms.len() >= 10, "expected a runtime term list");

    let conn = open_db_at(&live.env.db_path).expect("open db");
    conn.execute_batch("BEGIN").expect("begin read txn");
    let jobs: i64 = conn
        .query_row("SELECT COUNT(*) FROM ai_generation_jobs", [], |row| row.get(0))
        .expect("count during txn");

    let mut files = Vec::new();
    walk_files(&live.work, &mut files);
    for extra in ["projects.db-wal", "projects.db-shm"] {
        let path = live.work.join(extra);
        if path.exists() && !files.contains(&path) {
            files.push(path);
        }
    }
    let mut hits = Vec::new();
    let mut bytes = 0usize;
    for file in &files {
        let raw = fs::read(file).unwrap_or_default();
        bytes += raw.len();
        for (term_index, offset) in scan_bytes(&raw, &terms) {
            hits.push(json!({
                "file": file.strip_prefix(&live.work).unwrap_or(file).to_string_lossy(),
                "term_index": term_index,
                "offset": offset,
            }));
        }
    }
    conn.execute_batch("ROLLBACK").expect("rollback");

    let report = json!({
        "case": "white_label_scan",
        "terms": terms.len(),
        "files": files.len(),
        "bytes": bytes,
        "jobs_during_read_txn": jobs,
        "hits": hits,
    });
    live.write_report("white_label_scan", &report);
    assert!(hits.is_empty(), "white-label hits: {report}");
}

/// 客户端 SQLite 在活跃读事务下可读（白标扫描由本机脚本完成）。
#[tokio::test]
#[ignore = "live: opens the client DB produced by the earlier cases"]
async fn live_g4_client_db_readable() {
    let live = Live::new().await;
    let conn = open_db_at(&live.env.db_path).expect("open db");
    conn.execute_batch("BEGIN").expect("begin read txn");
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM ai_generation_jobs", [], |row| row.get(0))
        .expect("count jobs");
    conn.execute_batch("ROLLBACK").expect("rollback");
    println!("G4_CLIENT_DB_JOBS {count}");
    assert!(count >= 2, "expected at least two relay jobs");
}
