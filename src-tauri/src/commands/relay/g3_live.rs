//! G3a 真实链路联调驱动（`#[ignore]`，只有显式提供环境变量时才运行）。
//!
//! 为什么放在 crate 内而不是 `src-tauri/tests/` 或 `src-tauri/examples/`：
//! 六个 `#[tauri::command]` 只是薄封装，真正的链路（`submit_model`/`submit_split`/`submit_matting`/
//! `poll`/`export`）都是 crate 内可见的 `pub(crate)`/私有项，命令入口还需要 `AppHandle` 与
//! `State<ManagedState>`。外部集成测试或示例只能看到 `lumina_lib` 的 public API，要驱动这条链路必须
//! 改产品代码把内部函数提为 public（本卡不允许改产品代码）。因此这里复用 `commands/relay/tests.rs`
//! 同样的做法：临时目录 + `ManagedState::with_base_url` + `JobRuntimeEnv` 字面量，不读写真实
//! `app_data_dir`，只在 `cargo test -- --ignored` 时跑真实网络。
//!
//! 环境变量（全部由调用方在运行时注入，仓库内不写任何密钥/上游地址）：
//! - `G3_CONTROL_PLANE_URL`：本地 tranapi（可经响应取证代理）
//! - `G3_USERNAME` / `G3_PASSWORD`：员工账号
//! - `G3_ASSET_DIR`：`scripts/g3-multiview.py` 生成的夹具图目录
//! - `G3_WORK_DIR`：临时 app 数据目录（测试产物、导出物、日志留在这里供人工核查）
//! - `G3_PUBLIC_MODEL3D` / `G3_PUBLIC_SPLIT` / `G3_PUBLIC_MATTING`：白标模型 ID
//! - `G3_UPSTREAM_HOST`：仅白标扫描用（不落盘到任何报告/提交）

use super::*;
use crate::commands::ai::{open_db_at, JobRuntimeEnv};
use crate::managed::ManagedState;
use std::sync::Once;
use std::time::Instant;

const POLL_INTERVAL: Duration = Duration::from_secs(5);
const JOB_TIMEOUT: Duration = Duration::from_secs(1800);
/// 白标 6 禁词（方案 §4.5）。
const FORBIDDEN_TERMS: [&str; 6] = [
    "tencentmaas",
    "tokenhub",
    "hy-3d",
    "hunyuan",
    "myqcloud",
    "tencentcos",
];
/// 非对称对照的判据（先写在代码与报告里，再跑任务）。
/// T1：两份结果的三轴归一化包围盒（按边长降序，旋转稳健）最大单轴差 ≥ 0.20。
/// T2：该轴上的边长比（多视图 / 仅正视图）≥ 1.5。
/// T3（辅助佐证）：该轴中段（|u| ≤ 0.5）顶点占比之差 ≥ 0.10。
const T1_MIN_EXTENT_DELTA: f64 = 0.20;
const T2_MIN_EXTENT_RATIO: f64 = 1.5;
const T3_MIN_MID_BAND_DELTA: f64 = 0.10;
/// v2 判据（v1 现场证伪后，在**新一轮实测**之前写定）：
/// 物体在 glTF Y-up 里以 y=0 为底面，因此「竖直轴」取包围盒 min 最接近 0 的轴（回退到索引 1）。
/// 水平长宽比 = max(另两轴边长) / 竖直轴边长。正视图本身是 200×300 的竖矩形（宽高比 0.667），
/// 只看正视图不可能得到 ≥1.2 的水平长宽比；带侧面/顶面视图才能体现出沿 -Z 伸出的长柄（设计值 1.6）。
/// T4a：多视图结果的水平长宽比 ≥ 1.20。
/// T4b：多视图 / 仅正视图 的水平长宽比 ≥ 1.50。
const T4_MIN_HORIZONTAL_ASPECT: f64 = 1.20;
const T4_MIN_ASPECT_RATIO: f64 = 1.50;

fn env_var(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn require_env(name: &str) -> String {
    env_var(name).unwrap_or_else(|| panic!("G3 live driver requires env {name}"))
}

fn public_model(name: &str, default: &str) -> String {
    env_var(name).unwrap_or_else(|| default.to_string())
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

/// 复用已提交任务（`G3_REUSE_*` 环境变量）或执行提交；复用时提交 future 不会被 poll，因此不会真的提交。
async fn job_id_for(
    reuse: Option<String>,
    submit: impl std::future::Future<Output = Result<PublicRelayJob, ManagedError>>,
) -> String {
    match reuse {
        Some(id) => id,
        None => submit
            .await
            .unwrap_or_else(|error| panic!("submit rejected: {}", error.code.as_str()))
            .job_id,
    }
}

impl Live {
    async fn new() -> Self {
        let work = PathBuf::from(require_env("G3_WORK_DIR"));
        let assets = PathBuf::from(require_env("G3_ASSET_DIR"));
        init_log(&work);
        let project_id = env_var("G3_PROJECT_ID").unwrap_or_else(|| "g3probe".to_string());
        let mut env = JobRuntimeEnv {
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
        fs::create_dir_all(work.join("exports")).expect("create exports dir");

        let state = ManagedState::with_base_url(require_env("G3_CONTROL_PLANE_URL"));
        state
            .login(&require_env("G3_USERNAME"), &require_env("G3_PASSWORD"))
            .await
            .unwrap_or_else(|error| panic!("login failed: {}", error.code.as_str()));
        env.app_data_dir = work.clone();
        Self { env, state, work, assets, project_id }
    }

    fn project_dir(&self) -> PathBuf {
        self.env.app_data_dir.join("projects").join(&self.project_id)
    }

    fn asset(&self, relative: &str) -> String {
        self.assets.join(relative).to_string_lossy().into_owned()
    }

    async fn submit_model(&self, request: Value) -> Result<PublicRelayJob, ManagedError> {
        let request: SubmitModel3dJobRequest = serde_json::from_value(request).expect("valid model request");
        submit_model(&self.env, &self.state, request).await
    }

    async fn submit_split(&self, request: Value) -> Result<PublicRelayJob, ManagedError> {
        let request: SubmitModel3dSplitJobRequest =
            serde_json::from_value(request).expect("valid split request");
        submit_split(&self.env, &self.state, request).await
    }

    async fn submit_matting(&self, request: Value) -> Result<PublicRelayJob, ManagedError> {
        let request: SubmitImageMattingJobRequest =
            serde_json::from_value(request).expect("valid matting request");
        submit_matting(&self.env, &self.state, request).await
    }

    /// 轮询到终态；`poll` 的可重试错误按 5s 退避重试，其它错误直接失败。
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
                    tracing::warn!(code = error.code.as_str(), "g3 poll retry");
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

    fn state_path(&self) -> PathBuf {
        self.work.join("jobs.json")
    }

    fn remember(&self, key: &str, value: &str) {
        let mut map: BTreeMap<String, String> = fs::read(self.state_path())
            .ok()
            .and_then(|raw| serde_json::from_slice(&raw).ok())
            .unwrap_or_default();
        map.insert(key.to_string(), value.to_string());
        fs::write(self.state_path(), serde_json::to_vec_pretty(&map).unwrap()).expect("write jobs.json");
    }

    fn recall(&self, key: &str) -> String {
        let map: BTreeMap<String, String> = fs::read(self.state_path())
            .ok()
            .and_then(|raw| serde_json::from_slice(&raw).ok())
            .unwrap_or_default();
        map.get(key).cloned().unwrap_or_else(|| {
            panic!("missing {key} in {} (run the earlier case first)", self.state_path().display())
        })
    }

    fn write_report(&self, name: &str, report: &Value) {
        let path = self.work.join(format!("report-{name}.json"));
        fs::write(&path, serde_json::to_vec_pretty(report).unwrap()).expect("write report");
        println!("G3A_REPORT {} {}", name, serde_json::to_string(report).unwrap());
    }
}

// ---------------------------------------------------------------------------
// 产物检查
// ---------------------------------------------------------------------------

fn is_white_label_model_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("");
    let Some(rest) = stem.strip_prefix("model-") else { return false };
    let (id, tail) = match rest.find('-') {
        Some(at) => (&rest[..at], &rest[at..]),
        None => (rest, ""),
    };
    if id.len() != 12 || !id.chars().all(|c| c.is_ascii_hexdigit()) {
        return false;
    }
    if tail.is_empty() {
        return true;
    }
    let Some(index) = tail.strip_prefix("-part-") else { return false };
    !index.is_empty() && !index.starts_with('0') && index.chars().all(|c| c.is_ascii_digit())
}

/// 返回 PNG 中出现的元数据 chunk 类型（应为空）。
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

fn zip_entries(bytes: &[u8]) -> Vec<(String, Vec<u8>)> {
    let mut entries = Vec::new();
    let mut at = 0usize;
    while at + 30 <= bytes.len() && &bytes[at..at + 4] == b"PK\x03\x04" {
        let method = u16::from_le_bytes(bytes[at + 8..at + 10].try_into().unwrap());
        let compressed = u32::from_le_bytes(bytes[at + 18..at + 22].try_into().unwrap()) as usize;
        let size = u32::from_le_bytes(bytes[at + 22..at + 26].try_into().unwrap()) as usize;
        let name_len = u16::from_le_bytes(bytes[at + 26..at + 28].try_into().unwrap()) as usize;
        let extra_len = u16::from_le_bytes(bytes[at + 28..at + 30].try_into().unwrap()) as usize;
        assert_eq!(method, 0, "parts zip must use STORE");
        assert_eq!(compressed, size, "parts zip entry size mismatch");
        let name_at = at + 30;
        let data_at = name_at + name_len + extra_len;
        assert!(data_at + size <= bytes.len(), "truncated zip entry");
        let name = String::from_utf8(bytes[name_at..name_at + name_len].to_vec()).expect("utf8 entry name");
        entries.push((name, bytes[data_at..data_at + size].to_vec()));
        at = data_at + size;
    }
    assert!(!entries.is_empty(), "parts zip has no entries");
    entries
}

struct Mesh {
    positions: Vec<[f32; 3]>,
}

impl Mesh {
    fn load(path: &Path) -> Self {
        let bytes = fs::read(path).expect("read glb");
        Self { positions: parse_glb_positions(&bytes).unwrap_or_else(|error| panic!("{}: {error}", path.display())) }
    }

    fn extents(&self) -> ([f64; 3], [f64; 3]) {
        let mut min = [f64::INFINITY; 3];
        let mut max = [f64::NEG_INFINITY; 3];
        for position in &self.positions {
            for axis in 0..3 {
                let value = f64::from(position[axis]);
                if value < min[axis] {
                    min[axis] = value;
                }
                if value > max[axis] {
                    max[axis] = value;
                }
            }
        }
        (min, max)
    }

    fn normalized_extents_sorted(&self) -> [f64; 3] {
        let (min, max) = self.extents();
        let mut sizes = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
        let largest = sizes.iter().cloned().fold(0.0f64, f64::max).max(f64::MIN_POSITIVE);
        for size in &mut sizes {
            *size /= largest;
        }
        sizes.sort_by(|a, b| b.partial_cmp(a).unwrap());
        sizes
    }

    fn up_axis(&self) -> usize {
        let (min, _) = self.extents();
        let mut axis = 1usize;
        let mut best = f64::INFINITY;
        for candidate in 0..3 {
            let distance = min[candidate].abs();
            if distance < best {
                best = distance;
                axis = candidate;
            }
        }
        axis
    }

    fn horizontal_aspect(&self) -> (usize, f64, [f64; 3]) {
        let (min, max) = self.extents();
        let up = self.up_axis();
        let sizes = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
        let horizontal = (0..3)
            .filter(|axis| *axis != up)
            .map(|axis| sizes[axis])
            .fold(0.0f64, f64::max);
        (up, horizontal / sizes[up].max(f64::MIN_POSITIVE), sizes)
    }

    /// 沿 `axis` 的「中段顶点占比」：|u| ≤ 0.5 的顶点比例（u 为按该轴包围盒归一化到 [-1,1] 的坐标）。
    fn mid_band_share(&self, axis: usize) -> f64 {
        let (min, max) = self.extents();
        let half = (max[axis] - min[axis]) / 2.0;
        if half <= f64::EPSILON {
            return 1.0;
        }
        let center = (max[axis] + min[axis]) / 2.0;
        let inside = self
            .positions
            .iter()
            .filter(|position| ((f64::from(position[axis]) - center) / half).abs() <= 0.5)
            .count();
        inside as f64 / self.positions.len().max(1) as f64
    }
}

fn read_accessor_f32(json: &Value, bin: &[u8], accessor_index: u64) -> Result<Vec<[f32; 3]>, String> {
    let accessor = json["accessors"]
        .get(accessor_index as usize)
        .ok_or("missing accessor")?;
    if accessor["type"].as_str() != Some("VEC3") {
        return Err("POSITION is not VEC3".into());
    }
    if accessor["componentType"].as_u64() != Some(5126) {
        return Err("POSITION is not FLOAT".into());
    }
    let count = accessor["count"].as_u64().ok_or("missing count")? as usize;
    let view_index = accessor["bufferView"].as_u64().ok_or("missing bufferView")?;
    let view = json["bufferViews"].get(view_index as usize).ok_or("missing bufferView object")?;
    let base = view["byteOffset"].as_u64().unwrap_or(0) as usize
        + accessor["byteOffset"].as_u64().unwrap_or(0) as usize;
    let stride = view["byteStride"].as_u64().map(|s| s as usize).unwrap_or(12);
    let mut positions = Vec::with_capacity(count);
    for index in 0..count {
        let at = base + index * stride;
        if at + 12 > bin.len() {
            return Err("accessor out of bounds".into());
        }
        positions.push([
            f32::from_le_bytes(bin[at..at + 4].try_into().unwrap()),
            f32::from_le_bytes(bin[at + 4..at + 8].try_into().unwrap()),
            f32::from_le_bytes(bin[at + 8..at + 12].try_into().unwrap()),
        ]);
    }
    Ok(positions)
}

/// 只解析 GLB 容器里的 POSITION 顶点（上游 S0 实测为无 Draco/meshopt 的普通 glTF）。
fn parse_glb_positions(bytes: &[u8]) -> Result<Vec<[f32; 3]>, String> {
    if bytes.len() < 12 || &bytes[..4] != b"glTF" {
        return Err("not a GLB container".into());
    }
    let mut at = 12usize;
    let mut json_chunk: Option<&[u8]> = None;
    let mut bin_chunk: Option<&[u8]> = None;
    while at + 8 <= bytes.len() {
        let len = u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
        let kind = &bytes[at + 4..at + 8];
        let start = at + 8;
        let end = start + len;
        if end > bytes.len() {
            return Err("GLB chunk overflow".into());
        }
        match kind {
            b"JSON" => json_chunk = Some(&bytes[start..end]),
            b"BIN\0" => bin_chunk = Some(&bytes[start..end]),
            _ => {}
        }
        at = end;
    }
    let json: Value = serde_json::from_slice(json_chunk.ok_or("missing JSON chunk")?)
        .map_err(|_| "GLB JSON chunk is not valid JSON".to_string())?;
    let bin = bin_chunk.ok_or("missing BIN chunk")?;
    let mut positions = Vec::new();
    for mesh in json["meshes"].as_array().cloned().unwrap_or_default() {
        for primitive in mesh["primitives"].as_array().cloned().unwrap_or_default() {
            let Some(position_index) = primitive["attributes"]["POSITION"].as_u64() else { continue };
            positions.extend(read_accessor_f32(&json, bin, position_index)?);
        }
    }
    if positions.is_empty() {
        return Err("no POSITION accessors".into());
    }
    Ok(positions)
}


/// 只读 ZIP 中央目录里的条目名（上游 obj zip 使用 DEFLATE，不能用 STORE 假设）。
fn zip_names(bytes: &[u8]) -> Vec<String> {
    let mut names = Vec::new();
    let mut at = 0usize;
    while at + 46 <= bytes.len() {
        if &bytes[at..at + 4] != b"PK\x01\x02" {
            at += 1;
            continue;
        }
        let name_len = u16::from_le_bytes(bytes[at + 28..at + 30].try_into().unwrap()) as usize;
        let start = at + 46;
        if start + name_len > bytes.len() {
            break;
        }
        names.push(String::from_utf8_lossy(&bytes[start..start + name_len]).to_string());
        at = start + name_len;
    }
    names
}

fn compare_meshes(baseline: &Mesh, multiview: &Mesh) -> Value {
    let base_sorted = baseline.normalized_extents_sorted();
    let multi_sorted = multiview.normalized_extents_sorted();
    let deltas: Vec<f64> = (0..3).map(|axis| (base_sorted[axis] - multi_sorted[axis]).abs()).collect();
    let axis = (0..3).max_by(|a, b| deltas[*a].partial_cmp(&deltas[*b]).unwrap()).unwrap();

    // 索引对齐的包围盒（用于「同一侧」边长比与顶点分布）。
    let (base_min, base_max) = baseline.extents();
    let (multi_min, multi_max) = multiview.extents();
    let base_pairs: Vec<(f64, f64)> = (0..3).map(|axis| (base_min[axis], base_max[axis])).collect();
    let multi_pairs: Vec<(f64, f64)> = (0..3).map(|axis| (multi_min[axis], multi_max[axis])).collect();
    let largest = multi_pairs
        .iter()
        .chain(base_pairs.iter())
        .map(|(min, max)| max - min)
        .fold(0.0f64, f64::max)
        .max(f64::MIN_POSITIVE);
    let base_extent = (base_pairs[axis].1 - base_pairs[axis].0) / largest;
    let multi_extent = (multi_pairs[axis].1 - multi_pairs[axis].0) / largest;
    let ratio = multi_extent / base_extent.max(1e-9);
    let base_mid = baseline.mid_band_share(axis);
    let multi_mid = multiview.mid_band_share(axis);

    let t1 = deltas[axis] >= T1_MIN_EXTENT_DELTA;
    let t2 = ratio >= T2_MIN_EXTENT_RATIO;
    let t3 = (multi_mid - base_mid) >= T3_MIN_MID_BAND_DELTA;
    json!({
        "thresholds": {
            "t1_min_extent_delta": T1_MIN_EXTENT_DELTA,
            "t2_min_extent_ratio": T2_MIN_EXTENT_RATIO,
            "t3_min_mid_band_delta": T3_MIN_MID_BAND_DELTA
        },
        "axis": axis,
        "baseline": {
            "vertices": baseline.positions.len(),
            "bbox": {"min": base_min, "max": base_max},
            "normalized_extents_sorted": base_sorted,
            "mid_band_share": base_mid
        },
        "multiview": {
            "vertices": multiview.positions.len(),
            "bbox": {"min": multi_min, "max": multi_max},
            "normalized_extents_sorted": multi_sorted,
            "mid_band_share": multi_mid
        },
        "extent_delta_sorted": deltas[axis],
        "extent_ratio_same_axis": ratio,
        "mid_band_delta": multi_mid - base_mid,
        "t1_pass": t1, "t2_pass": t2, "t3_pass": t3,
        "views_used": t1 && t2
    })
}

// ---------------------------------------------------------------------------
// 用例公共流程
// ---------------------------------------------------------------------------

fn params(generate_type: &str, face_count: u32, tex_resolution: &str, model_format: &str) -> Value {
    json!({
        "generate_type": generate_type,
        "face_count": face_count,
        "face_strict": false,
        "pbr": false,
        "tex_resolution": tex_resolution,
        "tex_format": "png",
        "seamless": false,
        "keep_lighting": false,
        "ao_strength": 0.0,
        "model_format": model_format
    })
}

impl Live {
    fn check_outputs(&self, job: &PublicRelayJob) -> Vec<Value> {
        let project = self.project_dir();
        let mut checked = Vec::new();
        let files = job.result.as_ref().map(|result| result.files.clone()).unwrap_or_default();
        for file in files {
            let path = PathBuf::from(&file.path);
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            assert!(path.starts_with(project.join("outputs")), "file outside project outputs: {}", file.path);
            assert!(is_white_label_model_name(&name), "non-white-label filename: {name}");
            let relative = path.strip_prefix(project.join("outputs")).unwrap();
            let parts: Vec<String> = relative
                .components()
                .map(|part| part.as_os_str().to_string_lossy().to_string())
                .collect();
            assert_eq!(parts.len(), 3, "unexpected outputs layout: {}", file.path);
            let folder = parts[0].clone();
            let bytes = fs::read(&path).unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
            let mut entry = json!({
                "role": file.role, "format": file.format, "index": file.index,
                "path": file.path, "folder": folder, "bytes": bytes.len()
            });
            match file.role {
                RelayFileRole::Model | RelayFileRole::Part => {
                    assert_eq!(folder, "models", "3D file must land in outputs/models");
                }
                RelayFileRole::Preview | RelayFileRole::Image => {
                    assert_eq!(folder, "images", "image file must land in outputs/images");
                    let metadata = png_metadata_chunks(&bytes);
                    assert!(metadata.is_empty(), "PNG metadata in {name}: {metadata:?}");
                    entry["png_metadata"] = json!(metadata);
                    if file.role == RelayFileRole::Image {
                        // 抠图结果必须真的带 alpha 且确有透明像素（输入用的是不透明底图）。
                        let decoded = image::load_from_memory(&bytes)
                            .unwrap_or_else(|error| panic!("decode matting png {name}: {error}"));
                        assert!(decoded.color().has_alpha(), "matting result has no alpha channel");
                        let rgba = decoded.to_rgba8();
                        let transparent = rgba.pixels().filter(|pixel| pixel.0[3] < 255).count();
                        let opaque = rgba.pixels().filter(|pixel| pixel.0[3] == 255).count();
                        assert!(transparent > 0, "matting result has no transparent pixel");
                        assert!(opaque > 0, "matting result is fully transparent");
                        entry["alpha"] = json!({"transparent_pixels": transparent, "opaque_pixels": opaque});
                    }
                }
            }
            checked.push(entry);
        }
        checked
    }

    /// 导出：两种 destination 字节一致；部件 zip 解压后文件名与字节一致。
    async fn check_exports(&self, job: &PublicRelayJob) -> Value {
        let files = job.result.as_ref().map(|result| result.files.clone()).unwrap_or_default();
        let short = &job.job_id.replace('-', "")[..12];
        let root = self.work.join("exports").join(short);
        fs::create_dir_all(&root).unwrap();
        let mut records = Vec::new();

        for file in files.iter().filter(|file| file.role == RelayFileRole::Model) {
            let source = PathBuf::from(&file.path);
            let name = source.file_name().unwrap().to_string_lossy().to_string();
            let direct = root.join(format!("direct-{name}"));
            let direct_path = super::export_model_file(ExportModelFileRequest {
                source_path: file.path.clone(),
                destination: ExportDestination::Path { path: direct.to_string_lossy().into_owned() },
            }).await.unwrap_or_else(|error| panic!("export path failed: {}", error.code.as_str()));
            let directory = root.join("dir");
            fs::create_dir_all(&directory).unwrap();
            let via_dir = super::export_model_file(ExportModelFileRequest {
                source_path: file.path.clone(),
                destination: ExportDestination::Directory {
                    path: directory.to_string_lossy().into_owned(),
                    file_name: name.clone(),
                },
            }).await.unwrap_or_else(|error| panic!("export directory failed: {}", error.code.as_str()));
            let a = fs::read(&direct).expect("read direct export");
            let b = fs::read(&via_dir).expect("read directory export");
            assert_eq!(direct_path, direct.to_string_lossy());
            assert_eq!(Path::new(&via_dir).file_name().unwrap(), name.as_str());
            assert_eq!(a, b, "export bytes differ for {name}");
            assert_eq!(a, fs::read(&source).unwrap(), "export bytes differ from source for {name}");
            records.push(json!({"kind": "model", "file": name, "direct": direct_path, "directory": via_dir, "bytes": a.len()}));
        }

        let parts: Vec<String> = files
            .iter()
            .filter(|file| file.role == RelayFileRole::Part)
            .map(|file| file.path.clone())
            .collect();
        if !parts.is_empty() {
            let direct = root.join(format!("direct-{short}-parts.zip"));
            let direct_path = super::export_model_parts_zip(ExportModelPartsZipRequest {
                part_paths: parts.clone(),
                destination: ExportDestination::Path { path: direct.to_string_lossy().into_owned() },
            }).await.unwrap_or_else(|error| panic!("parts zip path failed: {}", error.code.as_str()));
            let directory = root.join("zipdir");
            fs::create_dir_all(&directory).unwrap();
            let via_dir = super::export_model_parts_zip(ExportModelPartsZipRequest {
                part_paths: parts.clone(),
                destination: ExportDestination::Directory {
                    path: directory.to_string_lossy().into_owned(),
                    file_name: format!("{short}-parts.zip"),
                },
            }).await.unwrap_or_else(|error| panic!("parts zip directory failed: {}", error.code.as_str()));
            let a = fs::read(&direct).unwrap();
            let b = fs::read(&via_dir).unwrap();
            assert_eq!(a, b, "parts zip bytes differ between destinations");
            let entries = zip_entries(&a);
            assert_eq!(entries.len(), parts.len(), "zip entry count");
            for (index, (name, data)) in entries.iter().enumerate() {
                assert_eq!(name, &format!("part-{}.glb", index + 1));
                assert_eq!(data, &fs::read(&parts[index]).unwrap(), "zip entry bytes for {name}");
            }
            records.push(json!({
                "kind": "parts_zip", "direct": direct_path, "directory": via_dir,
                "entries": entries.iter().map(|(name, data)| json!({"name": name, "bytes": data.len()})).collect::<Vec<_>>()
            }));
        }
        json!(records)
    }

    async fn report(&self, case: &str, job: &PublicRelayJob, elapsed: f64, extra: Value) -> Value {
        let files = self.check_outputs(job);
        let exports = self.check_exports(job).await;
        json!({
            "case": case,
            "job_id": job.job_id,
            "task": job.task,
            "status": job.status,
            "error": job.error,
            "recovery": job.recovery,
            "elapsed_s": (elapsed * 10.0).round() / 10.0,
            "files": files,
            "exports": exports,
            "extra": extra
        })
    }
}

// ---------------------------------------------------------------------------
// 用例 a：文生 3D（geometry）
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "live: needs G3_CONTROL_PLANE_URL/G3_USERNAME/G3_PASSWORD/G3_ASSET_DIR/G3_WORK_DIR"]
async fn live_text_to_3d_geometry() {
    let live = Live::new().await;
    let job_id = job_id_for(
        env_var("G3_REUSE_JOB"),
        live.submit_model(json!({
            "public_model_id": public_model("G3_PUBLIC_MODEL3D", "studio-3d"),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "prompt": "a plain ceramic mug with a single handle on the right side",
            "params": params("geometry", 20000, "4k", "glb")
        })),
    )
    .await;
    let (job, elapsed) = live.wait_job(&job_id).await;
    live.remember("text_job", &job.job_id);
    let report = live.report("text_to_3d_geometry", &job, elapsed, json!({"prompt": true})).await;
    live.write_report("text_to_3d_geometry", &report);
    assert_eq!(job.status, RelayStatus::Succeeded, "{report}");
}

// ---------------------------------------------------------------------------
// 用例 b：单图 textured（透明底 PNG）
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "live: needs G3_CONTROL_PLANE_URL/G3_USERNAME/G3_PASSWORD/G3_ASSET_DIR/G3_WORK_DIR"]
async fn live_single_image_textured() {
    let live = Live::new().await;
    let job_id = job_id_for(
        env_var("G3_REUSE_JOB"),
        live.submit_model(json!({
            "public_model_id": public_model("G3_PUBLIC_MODEL3D", "studio-3d"),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "views": {"front": live.asset("subject.png")},
            "params": params("textured", 100000, "2k", "glb")
        })),
    )
    .await;
    let (job, elapsed) = live.wait_job(&job_id).await;
    live.remember("textured_job", &job.job_id);
    let report = live.report("single_image_textured", &job, elapsed, json!({"input": "subject.png (RGBA)"})).await;
    live.write_report("single_image_textured", &report);
    assert_eq!(job.status, RelayStatus::Succeeded, "{report}");
}

// ---------------------------------------------------------------------------
// 用例 c：非对称多视图对照（多视图 vs 仅正视图）
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "live: needs G3_CONTROL_PLANE_URL/G3_USERNAME/G3_PASSWORD/G3_ASSET_DIR/G3_WORK_DIR"]
async fn live_asymmetric_multiview_comparison() {
    let live = Live::new().await;

    let baseline_id = job_id_for(
        env_var("G3_REUSE_BASELINE"),
        live.submit_model(json!({
            "public_model_id": public_model("G3_PUBLIC_MODEL3D", "studio-3d"),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "views": {"front": live.asset("object/front.png")},
            "params": params("geometry", 30000, "4k", "glb")
        })),
    )
    .await;
    let multiview_id = job_id_for(
        env_var("G3_REUSE_MULTIVIEW"),
        live.submit_model(json!({
            "public_model_id": public_model("G3_PUBLIC_MODEL3D", "studio-3d"),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "views": {
                "front": live.asset("object/front.png"),
                "back": live.asset("object/back.png"),
                "left": live.asset("object/left.png"),
                "right": live.asset("object/right.png"),
                "top": live.asset("object/top.png")
            },
            "params": params("geometry", 30000, "4k", "glb")
        })),
    )
    .await;

    let (baseline_job, baseline_elapsed) = live.wait_job(&baseline_id).await;
    let (multiview_job, multiview_elapsed) = live.wait_job(&multiview_id).await;
    let baseline_report = live.report("multiview_baseline_front_only", &baseline_job, baseline_elapsed, json!({"views": ["front"]})).await;
    let multiview_report = live.report("multiview_all_views", &multiview_job, multiview_elapsed, json!({"views": ["front","back","left","right","top"]})).await;
    live.write_report("multiview_baseline_front_only", &baseline_report);
    live.write_report("multiview_all_views", &multiview_report);
    assert_eq!(baseline_job.status, RelayStatus::Succeeded, "{baseline_report}");
    assert_eq!(multiview_job.status, RelayStatus::Succeeded, "{multiview_report}");

    let baseline_glb = baseline_report["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|file| file["role"] == json!("model") && file["format"] == json!("glb"))
        .map(|file| file["path"].as_str().unwrap().to_string())
        .expect("baseline glb");
    let multiview_glb = multiview_report["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|file| file["role"] == json!("model") && file["format"] == json!("glb"))
        .map(|file| file["path"].as_str().unwrap().to_string())
        .expect("multiview glb");
    let comparison = compare_meshes(&Mesh::load(Path::new(&baseline_glb)), &Mesh::load(Path::new(&multiview_glb)));
    let report = json!({
        "case": "asymmetric_multiview_comparison",
        "baseline_job": baseline_job.job_id,
        "multiview_job": multiview_job.job_id,
        "comparison": comparison
    });
    live.write_report("asymmetric_multiview_comparison", &report);
    assert_eq!(comparison["views_used"], json!(true), "multi-view images appear unused: {report}");
}


// ---------------------------------------------------------------------------
// 用例 c（v2）：同一夹具的另一轮对照，用 v1 之后写定的水平长宽比判据
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "live: needs G3_CONTROL_PLANE_URL/G3_USERNAME/G3_PASSWORD/G3_ASSET_DIR/G3_WORK_DIR"]
async fn live_asymmetric_multiview_comparison_v2() {
    let live = Live::new().await;
    let baseline_id = job_id_for(
        env_var("G3_V2_REUSE_BASELINE"),
        live.submit_model(json!({
            "public_model_id": public_model("G3_PUBLIC_MODEL3D", "studio-3d"),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "views": {"front": live.asset("object/front.png")},
            "params": params("geometry", 30000, "4k", "glb")
        })),
    )
    .await;
    let multiview_id = job_id_for(
        env_var("G3_V2_REUSE_MULTIVIEW"),
        live.submit_model(json!({
            "public_model_id": public_model("G3_PUBLIC_MODEL3D", "studio-3d"),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "views": {
                "front": live.asset("object/front.png"),
                "back": live.asset("object/back.png"),
                "left": live.asset("object/left.png"),
                "right": live.asset("object/right.png"),
                "top": live.asset("object/top.png")
            },
            "params": params("geometry", 30000, "4k", "glb")
        })),
    )
    .await;

    let (baseline_job, baseline_elapsed) = live.wait_job(&baseline_id).await;
    let (multiview_job, multiview_elapsed) = live.wait_job(&multiview_id).await;
    let baseline_report = live
        .report("multiview_v2_baseline_front_only", &baseline_job, baseline_elapsed, json!({"views": ["front"]}))
        .await;
    let multiview_report = live
        .report("multiview_v2_all_views", &multiview_job, multiview_elapsed, json!({"views": ["front", "back", "left", "right", "top"]}))
        .await;
    live.write_report("multiview_v2_baseline_front_only", &baseline_report);
    live.write_report("multiview_v2_all_views", &multiview_report);
    assert_eq!(baseline_job.status, RelayStatus::Succeeded, "{baseline_report}");
    assert_eq!(multiview_job.status, RelayStatus::Succeeded, "{multiview_report}");

    let glb_of = |report: &Value| -> String {
        report["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|file| file["role"] == json!("model") && file["format"] == json!("glb"))
            .map(|file| file["path"].as_str().unwrap().to_string())
            .expect("glb file")
    };
    let baseline_mesh = Mesh::load(Path::new(&glb_of(&baseline_report)));
    let multiview_mesh = Mesh::load(Path::new(&glb_of(&multiview_report)));
    let (baseline_up, baseline_aspect, baseline_sizes) = baseline_mesh.horizontal_aspect();
    let (multiview_up, multiview_aspect, multiview_sizes) = multiview_mesh.horizontal_aspect();
    let t4a = multiview_aspect >= T4_MIN_HORIZONTAL_ASPECT;
    let t4b = multiview_aspect / baseline_aspect.max(1e-9) >= T4_MIN_ASPECT_RATIO;
    let comparison = json!({
        "thresholds": {
            "t4_min_horizontal_aspect": T4_MIN_HORIZONTAL_ASPECT,
            "t4_min_aspect_ratio": T4_MIN_ASPECT_RATIO
        },
        "baseline": {
            "job_id": baseline_job.job_id,
            "up_axis": baseline_up,
            "axis_sizes": baseline_sizes,
            "horizontal_aspect": baseline_aspect,
            "vertices": baseline_mesh.positions.len(),
            "normalized_extents_sorted": baseline_mesh.normalized_extents_sorted()
        },
        "multiview": {
            "job_id": multiview_job.job_id,
            "up_axis": multiview_up,
            "axis_sizes": multiview_sizes,
            "horizontal_aspect": multiview_aspect,
            "vertices": multiview_mesh.positions.len(),
            "normalized_extents_sorted": multiview_mesh.normalized_extents_sorted()
        },
        "aspect_ratio": multiview_aspect / baseline_aspect.max(1e-9),
        "t4a_pass": t4a,
        "t4b_pass": t4b,
        "views_used": t4a && t4b
    });
    let report = json!({
        "case": "asymmetric_multiview_comparison_v2",
        "baseline_job": baseline_job.job_id,
        "multiview_job": multiview_job.job_id,
        "comparison": comparison
    });
    live.write_report("asymmetric_multiview_comparison_v2", &report);
    assert_eq!(comparison["views_used"], json!(true), "v2 criterion failed: {report}");
}

// ---------------------------------------------------------------------------
// 用例 d1：源有 FBX 直拆
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "live: needs G3_CONTROL_PLANE_URL/G3_USERNAME/G3_PASSWORD plus an earlier source job"]
async fn live_split_with_fbx_source() {
    let live = Live::new().await;
    let source_job = env_var("G3_SPLIT_SOURCE").unwrap_or_else(|| live.recall("textured_job"));
    let job_id = job_id_for(
        env_var("G3_REUSE_JOB"),
        live.submit_split(json!({
            "public_model_id": public_model("G3_PUBLIC_SPLIT", "studio-parts"),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "source_job_id": source_job
        })),
    )
    .await;
    let (job, elapsed) = live.wait_job(&job_id).await;
    let report = live.report("split_with_fbx_source", &job, elapsed, json!({"source_job_id": source_job})).await;
    live.write_report("split_with_fbx_source", &report);
    assert_eq!(job.status, RelayStatus::Succeeded, "{report}");
}

// ---------------------------------------------------------------------------
// 用例 d2：源无 FBX → 格式转换 → 拆分
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "live: needs G3_CONTROL_PLANE_URL/G3_USERNAME/G3_PASSWORD/G3_ASSET_DIR/G3_WORK_DIR"]
async fn live_split_with_conversion_source() {
    let live = Live::new().await;
    let source_id = job_id_for(
        env_var("G3_REUSE_SOURCE"),
        live.submit_model(json!({
            "public_model_id": public_model("G3_PUBLIC_MODEL3D", "studio-3d"),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "views": {"front": live.asset("object/front.png")},
            "params": params("geometry", 20000, "4k", "stl")
        })),
    )
    .await;
    let (source_job, source_elapsed) = live.wait_job(&source_id).await;
    let source_report = live.report("conversion_source", &source_job, source_elapsed, json!({"model_format": "stl"})).await;
    live.write_report("conversion_source", &source_report);
    assert_eq!(source_job.status, RelayStatus::Succeeded, "{source_report}");
    live.remember("conversion_source", &source_job.job_id);

    let split_id = job_id_for(
        env_var("G3_REUSE_SPLIT"),
        live.submit_split(json!({
            "public_model_id": public_model("G3_PUBLIC_SPLIT", "studio-parts"),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "source_job_id": source_job.job_id
        })),
    )
    .await;
    let (job, elapsed) = live.wait_job(&split_id).await;
    let report = live.report("split_with_conversion_source", &job, elapsed, json!({
        "source_job_id": source_job.job_id,
        "source_formats": source_report["files"].as_array().unwrap().iter()
            .map(|file| file["format"].clone()).collect::<Vec<_>>()
    })).await;
    live.write_report("split_with_conversion_source", &report);
    assert_eq!(job.status, RelayStatus::Succeeded, "{report}");
}

// ---------------------------------------------------------------------------
// 用例 e：抠图（未开通多媒体工具后付费时返回 quota_exceeded，记录为待开通）
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "live: needs G3_CONTROL_PLANE_URL/G3_USERNAME/G3_PASSWORD/G3_ASSET_DIR/G3_WORK_DIR"]
async fn live_image_matting() {
    let live = Live::new().await;
    let job_id = job_id_for(
        env_var("G3_REUSE_JOB"),
        live.submit_matting(json!({
            "public_model_id": public_model("G3_PUBLIC_MATTING", "studio-cutout"),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "image_path": live.asset(&env_var("G3_MATTING_IMAGE").unwrap_or_else(|| "subject_opaque.png".to_string()))
        })),
    )
    .await;
    let (job, elapsed) = live.wait_job(&job_id).await;
    let pending_activation = job.error.as_ref().map(|error| error.code.as_str().to_string())
        .map(|code| code == "quota_exceeded")
        .unwrap_or(false);
    let report = json!({
        "case": "image_matting",
        "job_id": job.job_id,
        "status": job.status,
        "error": job.error,
        "elapsed_s": (elapsed * 10.0).round() / 10.0,
        "pending_activation": pending_activation,
        "files": if job.status == RelayStatus::Succeeded { live.check_outputs(&job) } else { Vec::new() }
    });
    live.write_report("image_matting", &report);
    assert!(
        job.status == RelayStatus::Succeeded || pending_activation,
        "matting failed for a reason other than quota: {report}"
    );
    if pending_activation {
        println!("G3A_MATTING_PENDING_ACTIVATION {}", job.job_id);
    }
}


// ---------------------------------------------------------------------------
// G3b (a)：`model_format=obj` 的 geometry 生成（B3c 起 obj 映射为上游 FBX）
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "live: needs G3_CONTROL_PLANE_URL/G3_USERNAME/G3_PASSWORD/G3_ASSET_DIR/G3_WORK_DIR"]
async fn live_obj_format_generation() {
    let live = Live::new().await;
    let job_id = job_id_for(
        env_var("G3_REUSE_JOB"),
        live.submit_model(json!({
            "public_model_id": public_model("G3_PUBLIC_MODEL3D", "studio-3d"),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "views": {"front": live.asset("subject.png")},
            "params": params("textured", 100000, "2k", "obj")
        })),
    )
    .await;
    let (job, elapsed) = live.wait_job(&job_id).await;
    live.remember("obj_job", &job.job_id);
    let report = live.report("obj_format_generation", &job, elapsed, json!({
        "model_format": "obj",
        "note": "geometry 的 obj 请求不含 obj_zip（见 G3b 报告），因此用带纹理任务验证 obj_zip"
    }))
    .await;
    live.write_report("obj_format_generation", &report);
    assert_eq!(job.status, RelayStatus::Succeeded, "{report}");

    let files = report["files"].as_array().unwrap();
    let formats: Vec<String> = files
        .iter()
        .map(|file| file["format"].as_str().unwrap().to_string())
        .collect();
    assert!(formats.contains(&"obj_zip".to_string()), "missing obj_zip: {formats:?}");
    assert!(formats.contains(&"fbx".to_string()), "missing fbx: {formats:?}");
    let zip_path = files
        .iter()
        .find(|file| file["format"] == json!("obj_zip"))
        .map(|file| file["path"].as_str().unwrap().to_string())
        .expect("obj_zip path");
    assert!(zip_path.ends_with(".zip"), "obj zip must be delivered as .zip: {zip_path}");
    let names = zip_names(&fs::read(&zip_path).unwrap());
    let has = |extension: &str| names.iter().any(|name| name.to_ascii_lowercase().ends_with(extension));
    assert!(has(".obj"), "obj zip has no .obj entry: {names:?}");
    assert!(has(".mtl"), "obj zip has no .mtl entry: {names:?}");
    live.write_report("obj_format_generation_zip_entries", &json!({
        "case": "obj_format_generation_zip_entries", "job_id": job.job_id,
        "formats": formats, "zip_entries": names
    }));
}

// ---------------------------------------------------------------------------
// G3b (b)：以 obj 格式任务为源直接拆分
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "live: needs G3_CONTROL_PLANE_URL/G3_USERNAME/G3_PASSWORD and the obj-format source job"]
async fn live_split_from_obj_source() {
    let live = Live::new().await;
    let source_job = live.recall("obj_job");
    let job_id = job_id_for(
        env_var("G3_REUSE_JOB"),
        live.submit_split(json!({
            "public_model_id": public_model("G3_PUBLIC_SPLIT", "studio-parts"),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "source_job_id": source_job
        })),
    )
    .await;
    let (job, elapsed) = live.wait_job(&job_id).await;
    let report = live.report("split_from_obj_source", &job, elapsed, json!({"source_job_id": source_job})).await;
    live.write_report("split_from_obj_source", &report);
    assert_eq!(job.status, RelayStatus::Succeeded, "{report}");
}

// ---------------------------------------------------------------------------
// G3b (3)：提交被上游拒绝 → 不得计费（billable_units=0）
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "live: needs G3_CONTROL_PLANE_URL/G3_USERNAME/G3_PASSWORD and a model whose upstream id cannot be served"]
async fn live_upstream_rejected_billing() {
    let live = Live::new().await;
    let job_id = job_id_for(
        env_var("G3_REUSE_JOB"),
        live.submit_model(json!({
            "public_model_id": public_model("G3_PUBLIC_REJECT", "studio-3d-reject"),
            "project_id": live.project_id.clone(),
            "client_request_id": Uuid::new_v4().to_string(),
            "prompt": "a rejected submission",
            "params": params("geometry", 20000, "4k", "glb")
        })),
    )
    .await;
    let (job, elapsed) = live.wait_job(&job_id).await;
    let report = json!({
        "case": "upstream_rejected_billing",
        "job_id": job.job_id,
        "status": job.status,
        "error": job.error,
        "elapsed_s": (elapsed * 10.0).round() / 10.0,
        "files": if job.status == RelayStatus::Succeeded { live.check_outputs(&job) } else { Vec::new() }
    });
    live.write_report("upstream_rejected_billing", &report);
    assert_eq!(job.status, RelayStatus::Failed, "{report}");
    assert_eq!(
        job.error.as_ref().map(|error| error.code.as_str()),
        Some("upstream_rejected"),
        "{report}"
    );
}

// ---------------------------------------------------------------------------
// 用例 f：白标扫描（活跃读事务期间扫 SQLite / -wal / 日志 / 项目目录 / 导出物）
// ---------------------------------------------------------------------------

fn scan_bytes(buffer: &[u8], terms: &[String]) -> Vec<(String, usize)> {
    let lower: Vec<u8> = buffer
        .iter()
        .map(|byte| if byte.is_ascii_uppercase() { byte + 32 } else { *byte })
        .collect();
    let mut hits = Vec::new();
    for term in terms {
        let needle = term.as_bytes();
        let mut from = 0usize;
        while let Some(offset) = lower[from..].windows(needle.len()).position(|window| window == needle) {
            hits.push((term.clone(), from + offset));
            from += offset + 1;
            if from >= lower.len() {
                break;
            }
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

#[tokio::test]
#[ignore = "live: scans the artifacts produced by the earlier cases"]
async fn live_white_label_scan() {
    let live = Live::new().await;
    let mut terms: Vec<String> = FORBIDDEN_TERMS.iter().map(|term| term.to_string()).collect();
    if let Some(host) = env_var("G3_UPSTREAM_HOST") {
        terms.push(host.to_ascii_lowercase());
    }

    // 活跃读事务：整个扫描期间持有 projects.db 的读事务，确保 -wal 的可见内容也被覆盖。
    let conn = open_db_at(&live.env.db_path).expect("open db");
    conn.execute_batch("BEGIN").expect("begin read txn");
    let _count: i64 = conn
        .query_row("SELECT COUNT(*) FROM ai_generation_jobs", [], |row| row.get(0))
        .expect("read during txn");

    // 整个临时 app 数据目录：projects.db 与 -wal、lumina.log、projects/**（含 glb/fbx/stl/zip 内容）、
    // exports/**（全部导出物）、temp/**、jobs.json。
    let mut files = Vec::new();
    walk_files(&live.work, &mut files);
    for extra in ["projects.db-wal", "projects.db-shm"] {
        let path = live.work.join(extra);
        if path.exists() && !files.contains(&path) {
            files.push(path);
        }
    }
    assert!(!files.is_empty(), "no artifacts to scan");

    let mut hits = Vec::new();
    let mut scanned = 0usize;
    for file in &files {
        let bytes = fs::read(file).unwrap_or_default();
        scanned += bytes.len();
        for (term, offset) in scan_bytes(&bytes, &terms) {
            hits.push(json!({
                "file": file.strip_prefix(&live.work).unwrap_or(file).to_string_lossy(),
                "offset": offset,
                "term_index": terms.iter().position(|item| item == &term).unwrap()
            }));
        }
    }

    let mut exports = Vec::new();
    walk_files(&live.work.join("exports"), &mut exports);
    conn.execute_batch("ROLLBACK").expect("rollback read txn");
    drop(conn);

    let report = json!({
        "case": "white_label_scan",
        "scan_terms": terms.len(),
        "files": files.len(),
        "bytes": scanned,
        "hits": hits,
        "export_files": exports.len()
    });
    live.write_report("white_label_scan", &report);
    assert!(hits.is_empty(), "white-label hits: {report}");
}

#[cfg(test)]
mod g3_export_names {
    use super::*;

    #[test]
    fn white_label_name_rules() {
        assert!(is_white_label_model_name("model-0123456789ab.glb"));
        assert!(is_white_label_model_name("model-0123456789ab-part-12.glb"));
        assert!(is_white_label_model_name("model-0123456789ab.png"));
        assert!(!is_white_label_model_name("model-0123456789ab-part-0.glb"));
        assert!(!is_white_label_model_name("model-xyz.glb"));
        assert!(!is_white_label_model_name("hy-3d-0123456789ab.glb"));
    }
}
