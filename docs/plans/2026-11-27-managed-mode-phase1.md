# 企业托管模式一期计划（tranapi × Lumina-E）

> 来源：`/home/mir/Documents/tranapi/ARCHITECTURE_PLAN.md`（用户建议稿）+ `docs/agents/decisions.md` 2026-11-27 + Neon 代码调研 + GPT Sol 独立规划 + Carbon 计划评审（v2 已吸收其阻塞项）。本文件是 lead 的执行计划，卡片以此为准。

## 1. 终态

- 员工打开 Lumina-E：首次看到登录页；登录一次后自动续期，日常不再见到登录页。模型列表只出现后台配置的白标模型，生图、改图、分镜生成、批量 AI 补全、提示词润色、文本生成节点、内置 Agent 都能用。
- 账号面板显示企业名、姓名，可改密码、退出。后台停用员工/企业、改密、强制下线后，客户端在下一次请求或刷新时登出。
- 上游 `base_url`、`api_key`、真实模型名、供应商名只存在 Rust 内存；WebView（JS 状态、localStorage、invoke 出入参、`<img src>`、Console）、磁盘（SQLite/WAL、日志、项目目录、导出图片的元数据与文件名）和安装包里都找不到。正式包没有 DevTools。
- 图片上下行不经过 tranapi；tranapi 只收登录、刷新、改密、配置下发。
- tranapi 在东京 VPS `https://luminae.wmj.lol`；超管在后台完成企业、员工、供应商、白标模型、上游 Key 的维护与连通性测试。新增与现有 adapter 兼容的供应商或模型不需要发客户端。

## 2. 不做（一期）

用量上报/看板/CSV/对账；视频（含音视频上传节点）；员工自填 Key；企业自助后台；开放注册；图片中转/存储；自动更新检查（企业版另行分发）；与公开版 Lumina 的兼容或双构建。

## 3. 调研结论

| 事实 | 出处 |
|---|---|
| Key/Base URL 明文存于 `settingsStore` → localStorage | `src/stores/settingsStore.ts:1008-1147` |
| JS 每次经 `set_api_key`/`provider_config` 把 Key 传给 Rust | `imageGenerationRun.ts:348`、`imageProviderRuntime.ts:25-61` |
| 内置 Agent 在 JS 用 `createOpenAICompatible({apiKey})` 直连 LLM；按 `/deepseek/i` 注入 thinking | `agentModelFactory.ts:30-38,67-95` |
| 上游签名 URL 原样返回 JS，保存失败时进 `<img src>` | `openai.rs:902`、`Canvas.tsx:771-784` |
| `AIError` 直接 `to_string()` 给前端；日志写 endpoint/请求体；日志目录写死 `storyboard-copilot` | `error.rs:36`、`openai.rs:779-787`、`lib.rs:28-49` |
| 续查把 `base_url`、`status_url` 写进 SQLite 并从磁盘读 | `openai.rs:1021,1181,1207`、`gemini.rs:592-597` |
| zntcode 协议按**模型名**决定 quality、分辨率档、是否允许参考图；只发 Bearer | `openai.rs:188-256,764-820` |
| 生图结果原字节落盘，文件名含 provider/model；导出原字节 | `image.rs:81-135,1978-2055,2689-2724` |
| 无 project_id 的图片落 `app_data_dir/images`，任意项目保存会 prune 未被引用的文件 | `image.rs:1476-1485`、`project_state.rs:255-289` |
| 正式包开 DevTools，`csp: null`，`withGlobalTauri: true`，http 插件放行 `https://*` | `Cargo.toml:16`、`tauri.conf.json:14,36`、`capabilities/default.json:20-30` |
| 节点比例/分辨率写死全局选项，没用模型自身选项 | `ImageEditNode.tsx:53-54`、`imageGenerationOptions.ts:3-22` |
| 文本命令均非流式；仓库没用过 `tauri::ipc::Channel`；`reqwest` 无 `stream` | `commands/ai.rs:2214,2679`、`Cargo.toml:23` |
| 一结果节点绑定一个 job_id，单张可重试；前端按 `recovery` 字段退避 | `imageGenerationRun.ts:369-401`、`Canvas.tsx:738-767` |
| OpenAI 兼容 SSE 每帧带真实 `model`，AI SDK 写入消息 metadata 并持久化；网关可能 HTTP 200 + `data:{error}` | `agentThreadRepository.ts:53` |
| 启动时请求开源仓更新；视频节点 `connectMenu`、`agent.creatable` 仍开 | `App.tsx:167-192`、`nodeRegistry.ts:514,586,617-619` |
| AI SDK `fetch` 可替换，需返回 `Response(ReadableStream<Uint8Array>)` 并还原 status/content-type，取消要接 `init.signal` | ai-sdk.dev（openai-compatible 3.x） |
| VPS：Node 24.22、无 Docker、可用内存约 1.2G，nginx+certbot 服务多个站点 | 2026-11-27 只读检查 |

## 4. 单向门决策

1. **tranapi 技术栈**：Node 24 + Hono + `@hono/node-server` + `node:sqlite` + 手写版本化 SQL 迁移 + Zod；管理后台 React/Vite 由同一进程同源托管；systemd + 现有 nginx + certbot。不用 Drizzle（6 张表收益小，`drizzle-kit` 对 `node:sqlite` 未验证）、不用 Docker（VPS 没有，其它站点都是 systemd）。密码 `crypto.scrypt`，无原生模块。
2. **令牌**：不透明随机令牌，服务端只存 SHA-256 哈希（`sessions` 表），不用 JWT；停用/改密/强制下线即删会话行。access 2h；refresh 30 天滑动、每次刷新轮换，旧 refresh 立即失效。
3. **客户端会话持久化（用户 2026-11-27 定：软件自己管理，不用系统钥匙串）**：Rust 把 refresh_token 与公开账号信息写入 `app_data_dir/session.bin`，AES-256-GCM 加密，密钥由本机机器标识 + 应用固定盐经 HKDF-SHA256 派生（文件拷到别的电脑无法解密；这是防拷贝而非防本机恶意程序）；access 与路由只在内存；启动 `managed_restore()` 静默恢复；登出、refresh 401/403 时删除文件。L1b 引入 `aes-gcm`、`hkdf`、`machine-uid`。
4. **数据模型**：
   - `enterprises(id, name, code UNIQUE, status active|suspended, expires_at, note, created_at)`
   - `users(id, enterprise_id NULL=超管, username UNIQUE, display_name, password_hash, role super_admin|member, status active|disabled, must_change_password, last_login_at, created_at)`
   - `sessions(id, user_id, kind client|admin, access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at, last_used_at)`
   - `providers(id, code UNIQUE, name, adapter_type, base_url, auth_type bearer|x-api-key|x-goog-api-key, extra_headers_json, status, updated_at)`
   - `models(id, public_model_id UNIQUE, display_name, capability image|text, provider_id, upstream_model_id, group_code, supports_edit, max_reference_images, supports_vision, supports_tools, options_json, request_profile_json, enabled, sort_order, revision)`
   - `upstream_keys(id, enterprise_id, user_id NULL=企业兜底, provider_id, group_code DEFAULT '*', encrypted_api_key, key_hint, status active|revoked, note, updated_at)`；部分唯一索引 `UNIQUE(enterprise_id, COALESCE(user_id,0), provider_id, group_code) WHERE status='active'`。
   - Key 匹配四级：员工+分组 → 员工+`*` → 企业+分组 → 企业+`*`；都没有则该模型不下发。
   - Key 用 AES-256-GCM，主密钥在 systemd `EnvironmentFile`（0600，不进仓库、不进数据库备份）。
   - **路由 revision**：下发给客户端的 `route.revision = hash(provider.adapter_type, provider.base_url, provider.auth_type, provider.extra_headers, model.upstream_model_id, model.request_profile, 命中 key 的 id 与 updated_at)`，由服务端在组装时计算；改展示名、排序、选项不变，换供应商/地址/Key/真实模型必变。`models.revision` 列删除。
5. **adapter 与请求画像（客户端二进制不含任何供应商名或上游模型名）**：adapter 只有 `openai_image`、`openai_image_async`、`gemini_image`、`openai_chat`。现在按模型名写死在 Rust/TS 里的分支（quality、分辨率档、比例/像素尺寸、是否允许参考图、legacy 模型名映射、DeepSeek thinking、Responses API 切换）全部改成服务端下发的 `request_profile`，Rust 按画像组装请求；鉴权头按 `auth_type` + `extra_headers` 注入。画像字段由 L2/L4 从现有分支推导，用**差异测试**证明：现有每个 zntcode 模型在旧代码与“新代码 + 对应画像”下生成的请求体逐字段一致，然后删旧分支。
6. **错误**：上游错误在 Rust 边界映射为封闭枚举 `ManagedErrorCode`，原文不进 WebView/SQLite/日志：
   `auth_expired | account_disabled | password_change_required | control_plane_unavailable | model_unavailable | route_changed | rate_limited | quota_exceeded | content_filtered | invalid_input | upstream_timeout | upstream_error | download_failed | cancelled`。日志只记 request_id、阶段、错误码、HTTP 状态。
7. **任务与续查**：一张输出图一个 job（保持现有粒度与单张重试）。`ai_generation_jobs` 只存 `public_model_id`、`route_revision`、`output_scope`、上游 task id（或剥离 origin 的 path+query）、状态、错误码、本地结果路径。续查时先确保已加载 runtime-config（冷启动控制面不可达 → `control_plane_unavailable` 可重试退避，不判 `route_changed`），再用内存路由重拼 URL；revision 与当前路由不同或模型已撤回 → 以 `route_changed` 结束，绝不拿新路由查旧任务。前端不再自行保存结果（删除 `Canvas.tsx` 的 `autoSaveImageToProject` 调用、`useBatchAiFill.ts` 的 `persistImageSource` 调用）。
8. **结果图**：Rust 一律下载、剥离非像素元数据（PNG `tEXt/iTXt/zTXt/eXIf`、JPEG EXIF/XMP/C2PA 等）后原子写入；文件名 `luminae_<public_model_id>_<随机>.ext`。写入位置由 `output_scope` 决定：`Project(project_id)` → 项目目录；`BatchCrop(batch_id)` → 批量工具自己的会话目录（不进 `app_data_dir/images`，不会被 prune）。下载用自定义 redirect policy：跨 origin 跳转清空全部鉴权与扩展头（所有敏感 `HeaderValue` 标记 `set_sensitive`）。
9. **应用标识与目录**：`identifier` 改为 `lol.wmj.luminae`；日志改走 `app.path().app_log_dir()`；不迁移旧安装数据。控制面地址 `option_env!("LUMINA_CONTROL_PLANE_URL")`，默认 `https://luminae.wmj.lol`。
10. **正式包加固**：去掉 `devtools` feature；CSP：`default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' asset: http://asset.localhost blob: data:; media-src 同 img-src; connect-src 'self' ipc: http://ipc.localhost asset: http://asset.localhost blob: data: http://127.0.0.1:17372`（L6 以打包产物实测为准）；内部图片元数据键 `StoryboardCopilotMetadata` 改为中性名；Agent 改走 Rust 后移除前端 http 插件与权限；`withGlobalTauri` 关闭（若无依赖）；从 `invoke_handler`、源码、`Cargo.toml` 删除 `set_api_key`、`discover_*`、`test_text_api`、`list_models`、`generate_image`（若无调用）、`upload_*_to_tos`、`save_image_source_to_app_debug_dir`、视频取消命令、更新检查，以及 ai-media/fhl/codingplan/volcvideo/未注册 provider、TOS、前端静态模型定义与供应商文案；白标扫描脚本进 verify。
11. **外部 canvas-agent（MCP 桥）保留**：其快照已白名单裁剪（`canvasAgentSnapshot.ts:80-143`），错误码化后不泄露；音视频节点 `agent.creatable=false`。

## 5. 接口契约（B1 落成 `tranapi/docs/contract.md` + Zod schema；L1 用同一份做 Rust 类型）

### 5.1 客户端 HTTP（`/api/v1/client`）

```
POST /auth/login      {username, password}
  200 Tokens = {access_token, access_expires_at, refresh_token, refresh_expires_at,
                account:{user_id, username, display_name, enterprise_name, must_change_password}}
  401 invalid_credentials | 403 account_disabled | enterprise_suspended | enterprise_expired
POST /auth/refresh    {refresh_token} → 200 Tokens（轮换）| 401 invalid_refresh | 403 同上
POST /auth/change-password  Bearer {current_password, new_password}
  200 Tokens（该用户其它会话全部删除，must_change_password=false）| 400 weak_password | 401 wrong_password
POST /auth/logout     Bearer → 204
GET  /runtime-config?adapters=a,b,c  Bearer, Cache-Control: no-store
  200 {config_version, ttl_seconds: 900, models: [{
        public_model_id, display_name, capability: "image"|"text", sort_order,
        supports_edit, max_reference_images,            // image
        supports_vision, supports_tools, reasoning_efforts?: string[],   // text
        options?: {aspect_ratios, resolutions, default_aspect_ratio, default_resolution},  // image
        route: {revision, adapter_type, base_url, auth_type, api_key,
                upstream_model_id, extra_headers: {[k]: string}, request_profile: object} }]}
  403 password_change_required（不清会话，客户端引导改密）
错误体 {error:{code, message}}。
```

- **每个**客户端鉴权请求（含 runtime-config、change-password、logout）都重新校验员工、企业状态与有效期，不只在 refresh 时校验。
- 客户端规则：access 401 → 单飞 refresh 一次后重放；refresh 401/403 → 清内存、删钥匙串、发 `managed://session-changed {reason: expired|disabled}`；runtime-config 403 `password_change_required` → 只引导改密，不登出。

### 5.2 管理 HTTP（`/api/v1/admin`）

- `POST /auth/login`、`POST /auth/logout`：Cookie 会话（HttpOnly、Secure、SameSite=Strict）+ 所有写请求校验 `X-Requested-With`；初始超管用 `npm run create-admin -- <username>`（交互输入密码）在服务器上创建。
- 企业 CRUD/停用/恢复/有效期；员工 CRUD/批量建号/重置密码（置 `must_change_password`）/强制下线；供应商 CRUD；白标模型 CRUD（含 `options`、`request_profile`）；上游 Key 绑定/替换/吊销（只回 `key_hint`，吊销后同槽可重绑）；`POST /keys/:id/test` 用该 Key 调 `GET {base_url}/models`，只返回通/不通与 HTTP 状态。

### 5.3 Rust 与 IPC

```rust
struct Secret(String);            // Debug 输出 "***"；不实现 Serialize/Display
enum AuthType { Bearer, XApiKey, XGoogApiKey }
struct Route { revision: String, adapter: Adapter, base_url: Url, auth: AuthType, api_key: Secret,
               upstream_model_id: String, extra_headers: Vec<(String, Secret)>,
               request_profile: serde_json::Value /* L2/L4 定型 */ }
struct ManagedState { session: RwLock<Option<Session>>, epoch: AtomicU64, refresh_gate: Mutex<()> }
// Session { access: Secret, refresh: Secret, account: PublicAccount, routes: HashMap<String, Route>,
//           models: Vec<PublicModel>, routes_expire_at: Instant }
// 任何异步刷新返回时先比对 epoch，不同则丢弃结果（防登出后“幽灵复登”）。

// 新命令（L1 落地）
managed_login(username, password) -> PublicSession
managed_restore() -> Option<PublicSession>
managed_session() -> Option<PublicSession>
managed_logout() -> ()
managed_change_password(current, new) -> PublicSession   // 用返回的新令牌对原子替换内存与钥匙串
managed_catalog() -> Vec<PublicModel>                    // 去掉 route 的 models
agent_chat_stream(request_id, public_model_id, body_json, on_event: Channel<AgentStreamEvent>) -> ()   // L1 stub，L4 实现
agent_chat_cancel(request_id) -> ()
// 事件 managed://session-changed {reason: logout|expired|disabled|password_changed}

// 现有命令改签名（L2 实现，命令名不变，lib.rs 不动）
submit_generate_image_job(ImageJobInput{public_model_id, prompt, aspect_ratio, resolution,
        reference_images: Vec<LocalImageRef>, output_scope: Project{id}|BatchCrop{batch_id}, extra_params}) -> JobId
get_generate_image_job(job_id) -> PublicJob{status, local_path?, error?: ManagedError, recovery?}
retry_generate_image_job(job_id) -> PublicJob
cancel_generate_image_job(job_id) -> ()
// 现有命令改签名（L4 实现）
polish_text(PolishInput{public_model_id, template, custom_prompt?, text, image_paths?, reasoning_effort?}) -> String
generate_text(TextInput{public_model_id, messages/prompt, image_paths?, reasoning_effort?}) -> String
enum AgentStreamEvent { Head{status, content_type}, Chunk{text}, End, Failed{error: ManagedError} }
struct ManagedError { code: ManagedErrorCode, retryable: bool }
```

- 路由 TTL（15 分钟）到期：下一次需要路由时单飞拉 runtime-config。在途任务轮询时：新 revision 相同 → 继续；不同/撤回 → `route_changed`；控制面不可达（非 401/403）→ 用当前会话内的旧路由快照完成在途轮询，但不允许新提交。
- Agent 流：Rust 逐行解析 SSE，把每帧 `model` 改写为 `public_model_id`；遇顶层 `error` 帧（即使 HTTP 200）立即中止并发 `Failed`；按块发送，不逐字节。
- 前端：`src/commands/managed.ts`（invoke 封装）；`src/features/managed/`（会话 store、目录 store、登录页、账号面板、`PublicModel → ImageModelDefinition` 映射，统一 `providerId: 'managed'`）。

## 6. 卡片与依赖

```
S1 协议冒烟（等用户测试 Key） ─────────────────────────────┐(样例供 L2/L4 测试)
B1 tranapi 核心 ── B2 管理后台 ── B3 部署（先问用户）       │
L1 会话+命令面+追踪弹 ─┬─ L1b 钥匙串持久化                   │
                      ├─ L2 Rust 图片路由 ──────────────────┤
                      ├─ L4 Rust 文本+Agent 流 ──────────────┤
                      └─ L3a 前端画布/设置/IPC ─ L3b 批量工具 ┴─ L5 前端文本/Agent ─ L6 加固+清理+扫描 ─ G 联调验收
```

- 第一批：B1、L1、S1（并行）。
- 第二批（L1 合并后）：L1b、L2、L4、L3a 并行；B2 在 B1 后。
- L1 额外做两件预备工作：把文本命令及其私有辅助、测试原样搬到 `commands/text.rs`（纯搬移）；注册已有但未注册的 `cancel_generate_image_job`。此后 L2 只改 `commands/ai.rs`，L4 只改 `commands/text.rs`。
- 并行卡不共享文件：L1 配齐 `Cargo.toml` 依赖（reqwest `stream`、测试用 `mockito`；L1b 自己加加密依赖，同批其它卡不动 `Cargo.toml`）与 `lib.rs` 新命令注册；L2/L4 只改现有命令的函数体与签名、不动 `lib.rs`；旧命令注册的删除归 L6。
- L3a → L5 → L6 顺序执行，可依次修改 `settingsStore.ts`。L3b 已并入 L3a（删除图片 BYOK 字段会同时打断批量工具编译，必须同卡完成）。
- 视频（2026-11-27 执行时定）：只隐藏节点与设置入口，视频代码与 `videoApis` 字段暂留（无 UI 可填），二期再做托管化；L6 清除其中的预设上游地址。

| 卡 | 拥有的文件 | 要点 |
|---|---|---|
| S1 | `tranapi/spikes/` | 用测试 Key 实测：同步/异步生图、双参考图编辑、结果是否 302 及无鉴权能否下载、两把不同分组 Key 交叉调用、chat SSE（工具调用分片、视觉、200 内 error 帧、中途断开）；产出替换过 Key/域名的样例 |
| B1 | `tranapi/` 除 `admin-ui/`、`deploy/` | §4.1/4.2/4.4、§5.1/5.2、`create-admin`、连通性测试、`docs/contract.md`、`AGENTS.md` |
| B2 | `tranapi/admin-ui/` | 登录 + 企业/员工/供应商/模型/Key 五个页面，Key 只显示末 4 位 |
| B3 | `tranapi/deploy/`、VPS | systemd、nginx 站点、certbot、每日 `VACUUM INTO` 备份（0600） |
| L1 | `src-tauri/src/managed/*`、`lib.rs`、`Cargo.toml`、`src/commands/managed.ts`、`src/features/managed/*`、`App.tsx` 登录门、`availableModels.ts` 最小接入 | 追踪弹：登录 → 拉目录 → 画布图片节点下拉里出现白标模型（生成尚不可用） |
| L1b | `src-tauri/src/managed/session_file.rs` 及其调用点、`Cargo.toml` | 加密会话文件存取 refresh、`managed_restore` |
| L2 | `commands/ai.rs`（图片部分）、`ai/providers/{openai,gemini,image_input}.rs`、`ai/error.rs`、`commands/image.rs`（下载/落盘/元数据/文件名） | §4.5–4.8，差异测试后删旧分支；`image_input.rs` 修 Windows `file:///C:/` 与 `asset://` 解析并删远程拉取分支 |
| L4 | `commands/text.rs`、`src-tauri/src/managed/agent_stream.rs` | 文本图片入参改收本地路径，调用 `image_input.rs` 现有的读取函数转 data URL（不改该文件，Windows `file:///C:/`、`asset://` 修复由 L2 负责）；`test_text_api` 一并删除 |
| L3a | `settingsStore.ts`（图片/视频字段）、设置页、`src/commands/ai.ts`、`tauriAiGateway.ts`、`ports.ts`、`imageProviderRuntime.ts`、`imageGenerationRun.ts`、`imageGenerationRetry.ts`、`ImageEditNode`、`StoryboardGenNode`、`GenerationRecordPopover`、`generationErrorReport.ts`、`Canvas.tsx`、`nodeRegistry.ts`、`ModelPickers.tsx`/`agentThreadActions.ts` 中读图片配置的部分、i18n | 节点用模型自身选项；生成记录只写白标名；音视频节点 menu/connectMenu/creatable 全关 |
| L3b | `src/features/batch-image-crop/**` | 批量补全走白标，`output_scope=BatchCrop`，`supports_edit` 精确放行 |
| L5 | `settingsStore.ts`（文本字段）、`textPolishService.ts`、`textGenerationService.ts`、`TextGenerationNode`、`TextModelSelector`、`src/features/agent/**` 中模型/传输部分 | 自定义 fetch → `agent_chat_stream`；删除 `agentModelProbe.ts`、`agentModelCapabilities.ts`（能力来自目录） |
| L6a | `src-tauri/**`、`.github/workflows/build.yml`、`scripts/check-white-label.mjs` | §4.9–4.10 的 Rust/配置/CI 部分；与 L5 并行 |
| L6b | `src/**` | L5 之后：前端对已删命令的调用、更新检查与日志入口、`@tauri-apps/plugin-http` 依赖、i18n 中的供应商字样；白标 allowlist 清零 |
| G | 无代码 | 真 tranapi staging + 测试 Key 全链路；Sol 独立探针 |

### 验收要点（正式卡片逐条展开为“输入 → 期望 → 证据”）

- **S1**：两把不同分组 Key 交叉调用的真实状态码；302 无鉴权下载是否成功；200 内 error 帧是否出现。
- **B1**：停用员工/停用企业/过期企业持**未过期 access** 调 runtime-config → 403；`adapters` 不含的、缺 Key 的模型不下发；改供应商地址或换/吊销 Key 后受影响模型 `route.revision` 变化，改展示名不变；吊销后同槽可重绑；改密后旧 refresh 401；DB 与日志 grep 明文 Key 为 0；备份 + 主密钥恢复后能解密。
- **B2**：截图；保存模型不丢 `options`/`request_profile`；Key 只显示末 4 位。
- **B3**：部署前后其它站点 curl 状态不变；`/healthz` 200；并发写入下备份 `PRAGMA integrity_check=ok`，文件 0600。
- **L1**：10 个并发过期请求只 refresh 一次；refresh 途中登出，返回后不恢复会话；控制面 403 → 清会话 + 事件；`password_change_required` 不登出且阻止进项目页；`PublicSession`/`PublicModel` 序列化不含 `api_key`/`base_url`/`upstream_model_id`/`request_profile`（测试断言）；登录页中英文截图；图片节点下拉出现 mock 目录里的白标模型。
- **L1b**：重启后静默恢复；restore/refresh 遇 5xx 或断网不删会话文件（下次再试）；refresh 401 → 会话文件被删；登出 → 删；文件内容不含明文 refresh（字节搜索哨兵为 0）；换一个机器标识后解密失败并回到登录页（不崩溃）。
- **L2**：差异测试覆盖现有全部 zntcode 模型；同步/异步都只回本地路径；种入带 `tEXt`/EXIF 标记的图，落盘与导出均已剥离，文件名无上游标识；跨 origin 302 不带 `x-api-key`/`x-goog-api-key`/extra 头（mockito 两个 origin）；下载失败不记成功；`BatchCrop` 产物在 `upsert_project_record` 后仍在；强杀重启后续查按库里的 `output_scope` 落到原位置；冷启动控制面不可达时任务保持可重试而非 `route_changed`；revision 变化后续查以 `route_changed` 结束且不重复提交；SQLite/日志 grep 哨兵 Key 与域名为 0。
- **L3a**：不支持编辑的模型连参考图时不可提交；仅 1:1 的模型只给 1:1；`getConnectMenuNodeTypes` 与 agent creatable 表无音视频节点；`settings-storage` 无 apiKey/baseUrl；生成记录与复制报告只含白标名。
- **L3b**：`supports_edit=false` 的模型被拦截；补全只改目标区；结果在项目保存后不丢。
- **L4**：mock SSE 含上游 `model` 与 200 内 error 帧 → Chunk 内 `model` 已改写、错误转 `Failed{code}`；cancel 后上游连接关闭；跨分片的哨兵 Key/域名不出现在任何 Chunk；非 2xx → `Failed`。
- **L5**：用真实 `createOpenAICompatible({fetch})` 接模拟 Channel（含跨分片中文 UTF-8 与 abort）跑通工具循环与 `ask_user` 回填；Stop 中止流；`supports_vision=false` 时隐藏 `view_images`；`agent_messages.metadata_json` 无上游模型名。
- **L6**：正式包 F12 无反应；`invoke('list_models')`、`invoke('set_api_key')` 报未知命令；打包产物导入图片、生图预览无 CSP 报错；白标扫描对种入标记的样本报错、对干净构建（二进制 `strings`、`dist/`）通过。
- **G**：登录/改密/停用踢下线/热切换上游；注入上游 4xx/502 并复制错误报告；强杀后续查（含切路由）；对 `*.db*`、日志、导出图（`exiftool`/`strings`）扫描 0 命中；抓包确认图片流量不经 tranapi。

## 7. 风险

- zntcode 分组 Key 能否跨分组：S1 答；不能则后台保存模型时校验 `group_code` 与 Key 分组匹配。
- request_profile 推导不完整：差异测试兜底；未覆盖的旧模型名分支不得删除，必须先补画像。
- Agent 流吞吐/取消：按块发送 + request_id 取消表；S1 提供真实分片样例。
- L2 与 L4 同在 `commands/ai.rs`：按函数清单划界，lead 在派 L4 前核对。
- 控制面宕机：在途任务用旧路由快照完成；新提交提示 `control_plane_unavailable`，不清本地项目。

## 8. 用户一次性清单

1. ~~`luminae.wmj.lol` A 记录~~ 已完成（2026-11-27 解析到 `124.156.230.164`）。
2. ~~zntcode 测试 Key~~ 已提供，存于 `worktrees/tranapi/S1/.env.spike`（0600，gitignore）；测试结束后建议在 zntcode 后台作废换新。

## 9. 已定

见 `docs/agents/decisions.md`（2026-11-27）。
