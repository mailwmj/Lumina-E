# 企业托管模式一期计划（tranapi × Lumina-E）

> 来源：`/home/mir/Documents/tranapi/ARCHITECTURE_PLAN.md`（用户建议稿）+ 2026-11-27 用户决策 + Neon 代码调研 + GPT Sol 独立规划。本文件是 lead 的执行计划，卡片以此为准。

## 1. 终态

- 员工打开 Lumina-E 先看到登录页；用后台建的账号登录后，模型列表只出现白标模型（如 `Studio-2.6`），生图、改图、分镜生成、批量 AI 补全、提示词润色、文本生成节点、内置 Agent 都能用。
- 账号页显示企业名、姓名，可改密码、退出登录。后台停用员工或企业后，客户端在下一次刷新（≤15 分钟）或下一次请求时被登出。
- 上游 `base_url`、`api_key`、真实模型名、供应商名只存在 Rust 内存；WebView（JS 状态、localStorage、invoke 出入参、`<img src>`、Console）、磁盘（SQLite/WAL、日志、项目目录、导出物）和安装包里都找不到。正式包不带 DevTools。
- 图片上下行不经过 tranapi；tranapi 只收登录、刷新、改密、配置下发请求。
- tranapi 部署在东京 VPS `https://luminae.wmj.lol`，超管在后台完成企业、员工、供应商、白标模型、上游 Key 的增删改与连通性测试。

## 2. 不做（一期）

用量上报、用量看板、CSV 账单、上游对账（用户在上游后台人工查看）；视频生成（节点隐藏）；员工自填任何 Key；企业自助子后台；开放注册；图片中转/存储；与公开版 Lumina 的兼容或双构建。

## 3. 调研结论（决定了计划的事实）

| 事实 | 出处 |
|---|---|
| 所有 Key/Base URL 明文存于 `settingsStore` → localStorage | `src/stores/settingsStore.ts:1008-1147` |
| 每次调用由 JS 经 `set_api_key`/`provider_config` 把 Key 传给 Rust；Rust 不持有配置 | `imageGenerationRun.ts:348`、`imageProviderRuntime.ts:25-61` |
| 内置 Agent 在 JS 里用 `createOpenAICompatible({apiKey})` 直连 LLM | `agentModelFactory.ts:67-95` |
| 上游签名 URL 原样返回 JS；保存失败时写进 `<img src>` | `openai.rs:902`、`Canvas.tsx:771-784` |
| `AIError` 直接 `to_string()` 给前端，含 URL 与原始响应体；日志写 endpoint/请求体 | `error.rs:36`、`openai.rs:779-787` |
| 断点恢复把 `base_url` 写进 SQLite，轮询从磁盘读 | `openai.rs:1021,1181,1207` |
| 正式包开着 DevTools，`csp: null`，`withGlobalTauri: true`，http 插件放行 `https://*` | `Cargo.toml:16`、`tauri.conf.json:14,36`、`capabilities/default.json:20-30` |
| zntcode 走 `OpenAiProvider::chaomo()`：`/images/generations`、`/images/edits` 带 `async: true`，`GET /images/{task_id}` 轮询；按模型名决定分辨率/是否允许参考图 | `openai.rs:49,188-230,689-805,1037` |
| 节点比例/分辨率写死全局选项，没用模型自己的 `aspectRatios/resolutions` | `ImageEditNode.tsx:53-54`、`imageGenerationOptions.ts:3-22` |
| 三个文本命令都是非流式；仓库没用过 `tauri::ipc::Channel`；`reqwest` 没开 `stream` | `commands/ai.rs:2214,2679`、`Cargo.toml:23` |
| AI SDK 的 `fetch` 可替换，返回 `Response(ReadableStream<Uint8Array>)` 且需还原 status/content-type；取消要自己接 `init.signal` | ai-sdk.dev（openai-compatible 3.x） |
| VPS：Node 24.22、无 Docker、可用内存约 1.2G，nginx+certbot 已服务多个站点 | 2026-11-27 只读登录检查 |
| Node 24 `node:sqlite` 为 Release Candidate，无需 flag；`crypto.scrypt` 内置 | nodejs.org |

## 4. 单向门决策

1. **tranapi 技术栈**：Node 24 + Hono + `@hono/node-server` + `node:sqlite` + 手写版本化 SQL 迁移 + Zod；管理后台 React/Vite 由同一进程同源托管；systemd + 现有 nginx + certbot。
   - 不用 Drizzle：6 张表，ORM 收益小，`drizzle-kit` 对 `node:sqlite` 行为未验证。
   - 不用 Docker：VPS 上没有，2G 机器上的其它站点都是 systemd。
   - 密码用 `crypto.scrypt`（零依赖），不引入原生模块。
2. **令牌**：不透明随机令牌，服务端只存 SHA-256 哈希（`sessions` 表），不用 JWT——停用/改密/强制下线直接删会话行，即时生效。access 2h，refresh 30 天滑动且每次刷新轮换。
3. **客户端会话持久化**：登录一次长期有效。refresh_token 存系统钥匙串（Rust `keyring` crate：Windows 凭据管理器、macOS 钥匙串），access 与路由只在内存；refresh 为 30 天滑动有效期（每次刷新轮换并重新计时），所以每天用的员工不会再见到登录页，后台停用、改密、强制下线立即失效。启动时 `managed_restore()` 静默恢复。macOS 包目前未签名，钥匙串在每次升级后可能弹一次“允许访问”，签名后消失。
4. **数据模型**（无 `usage_events`、无 `reconcile_driver`）：
   - `enterprises(id, name, code UNIQUE, status active|suspended, expires_at, note, created_at)`
   - `users(id, enterprise_id NULL=超管, username UNIQUE, display_name, password_hash, role super_admin|member, status active|disabled, must_change_password, last_login_at, created_at)`
   - `sessions(id, user_id, kind client|admin, access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at, last_used_at)`
   - `providers(id, code UNIQUE, name, adapter_type, base_url, auth_type bearer|x-api-key|x-goog-api-key, extra_config_json, status, updated_at)`
   - `models(id, public_model_id UNIQUE, display_name, capability image|text, provider_id, upstream_model_id, group_code, supports_edit, max_reference_images, options_json, supports_vision, supports_tools, enabled, sort_order, revision)`
   - `upstream_keys(id, enterprise_id, user_id NULL=企业兜底, provider_id, group_code DEFAULT '*', encrypted_api_key, key_hint, status active|revoked, note, updated_at)`；同一 `(enterprise_id, user_id, provider_id, group_code)` 最多一把 active。
   - Key 匹配顺序沿用建议稿四级：员工+分组 → 员工+`*` → 企业+分组 → 企业+`*`；都没有则该模型不下发。
   - Key 用 AES-256-GCM 加密，主密钥来自 systemd `EnvironmentFile`（0600，不进仓库、不进数据库备份）。
5. **adapter 类型**（客户端二进制里不出现任何供应商名）：`openai_image`（同步标准协议）、`openai_image_async`（zntcode 现用的 async+task 轮询方言）、`gemini_image`、`openai_chat`。对应现有 `OpenAiImageProtocol::{Standard, Chaomo}`、`gemini.rs`、文本 chat 实现；不新写协议。
6. **错误**：Rust 边界把一切上游错误映射为固定错误码 `{code, retryable}`，上游原文不进 WebView、不进 SQLite、不进日志；日志只记 request_id、阶段、错误码、HTTP 状态。比“动态抹域名”更可靠，无需维护敏感词表。
7. **任务恢复**：保留重启后续查。`ai_generation_jobs` 只存 `public_model_id`、`route_revision`、上游 task id、状态、错误码、本地结果路径；不存 `base_url`。重启登录后若路由 revision 未变则续查，变了则以 `route_changed` 结束，由用户决定重跑。
8. **结果图**：Rust 一律下载、校验后原子写入项目目录（批量工具写其临时目录），只把本地路径交给 JS；下载跨域跳转不带鉴权头。
9. **应用标识**：`identifier` 从 `com.storyboard.copilot` 改为新值（如 `lol.wmj.luminae`），得到全新数据目录；不迁移旧安装的 BYOK 配置和项目。
10. **正式包加固**：去掉 `devtools` feature；设 CSP；Agent 改走 Rust 后移除前端 http 插件与通配权限；`withGlobalTauri` 关闭（若无依赖）；删除未注册供应商和代码里的供应商默认地址；新增白标字串扫描脚本（扫 `dist/`、安装包、项目 SQLite/日志样本），进 verify。

## 5. 接口契约（卡片共用；B1 落成 `tranapi/docs/contract.md` + Zod schema）

### 5.1 客户端 HTTP（`/api/v1/client`）

```
POST /auth/login      {username, password}
  200 {access_token, access_expires_at, refresh_token, refresh_expires_at,
       account:{user_id, username, display_name, enterprise_name, must_change_password}}
  401 invalid_credentials | 403 account_disabled | enterprise_suspended | enterprise_expired
POST /auth/refresh    {refresh_token} → 200 同上（refresh 轮换，旧的立即失效）| 401 | 403
POST /auth/change-password  Bearer {current_password, new_password}
  200 新令牌对（该用户其它会话全部删除）| 400 weak_password | 401 wrong_password
POST /auth/logout     Bearer → 204
GET  /runtime-config?adapters=a,b,c  Bearer, Cache-Control: no-store
  200 {config_version, ttl_seconds: 900, models: [{
        public_model_id, display_name, capability: "image"|"text",
        supports_edit, max_reference_images, supports_vision, supports_tools,
        options: {aspect_ratios: string[], resolutions: string[],
                  default_aspect_ratio, default_resolution},
        sort_order,
        route: {revision, adapter_type, base_url, auth_type, api_key,
                upstream_model_id, extra_headers?: {[k]: string}} }]}
错误体统一 {error:{code, message}}；401 → 客户端刷新一次；403 → 客户端清会话登出。
```

### 5.2 管理 HTTP（`/api/v1/admin`，Cookie 会话 + SameSite=Strict + `X-Requested-With` 校验）

企业 CRUD/停用/恢复/有效期；员工 CRUD/批量建号/重置密码/强制下线；供应商 CRUD；白标模型 CRUD（改 `provider_id`/`upstream_model_id` 即热切换，`revision` 自增）；上游 Key 绑定/替换/吊销（只回 `key_hint`）；`POST /keys/:id/test` 由服务端用该 Key 调 `GET {base_url}/models` 返回通/不通。

### 5.3 Rust 内部与 IPC

```rust
struct Secret(String);                 // Debug 输出 "***"，不实现 Serialize
struct Route { revision: u64, adapter: Adapter, base_url: Url, auth: AuthType,
               api_key: Secret, upstream_model_id: String, extra_headers: Vec<(String, Secret)> }
struct RouteTable { fetched_at: Instant, ttl: Duration, routes: HashMap<String, Route> }
// managed::state —— tauri::State<ManagedState>，内含 RwLock<Option<Session>>, epoch: AtomicU64

// 暴露给 JS 的命令（只返回 Public* DTO）
managed_login(username, password) -> PublicSession
managed_restore() -> Option<PublicSession>        // 启动时用钥匙串里的 refresh 静默恢复
managed_session() -> Option<PublicSession>
managed_logout() -> ()
managed_change_password(current, new) -> ()
managed_catalog() -> Vec<PublicModel>             // 5.1 的 models 去掉 route
// 事件：managed://session-changed {reason: logout|expired|disabled}

submit_generate_image_job(ImageJobInput{public_model_id, prompt, aspect_ratio, resolution,
                          reference_images, project_id?, count, ...}) -> JobId
get_generate_image_job(job_id) -> PublicJob{status, local_paths?, error?: ManagedError}
retry_generate_image_job(job_id) -> PublicJob
polish_text(PolishInput{public_model_id, template, text, images?}) -> String
generate_text(TextInput{public_model_id, ...}) -> String
agent_chat_stream(request_id, public_model_id, body_json, on_event: Channel<AgentStreamEvent>) -> ()
agent_chat_cancel(request_id) -> ()
enum AgentStreamEvent { Head{status, content_type}, Chunk{text}, End, Failed{error: ManagedError} }
struct ManagedError { code: String, retryable: bool }
```

前端：`src/commands/managed.ts`（invoke 封装）、`src/features/managed/`（会话 store、目录 store、登录页、账号面板）。目录 store 把 `PublicModel` 转成现有 `ImageModelDefinition`（统一 `providerId`，节点改用模型自己的比例/分辨率）。

## 6. 卡片与依赖

```
契约(lead) ─┬─ S1 协议冒烟
            ├─ B1 tranapi 核心 ── B2 管理后台 ──┐
            │                └── B3 部署 ────────┤
            └─ L1 Rust 会话+命令面 ─┬─ L2 Rust 图片路由 ──┐
                                   ├─ L3 前端图片+BYOK删除 ┼─ L5 前端文本/Agent ─ L6 加固+白标扫描 ─ G 联调验收
                                   └─ L4 Rust 文本+Agent流 ┘
```

并行车道：{B1, L1, S1} → {B2, B3, L2, L3, L4} → L5 → L6 → G。文件归属：

| 卡 | 拥有的文件 | 要点 | 验收（节选，正式卡片补全） |
|---|---|---|---|
| S1 协议冒烟 | `tranapi/spikes/`（不进 Lumina-E） | 用测试 Key 实测：同步/异步生图、双参考图编辑、结果下载是否需鉴权、跳转域名；chat SSE 工具调用分片、视觉输入、中途断开。产出脱敏样例供 L2/L4 测试 | 每项附请求/响应形状（Key、域名已替换）；分组 Key 能否跨分组调用的结论 |
| B1 tranapi 核心 | `tranapi/` 除 `admin-ui/`、`deploy/` | 迁移、加密、客户端与管理 API、四级 Key 匹配、连通性测试 | 停用员工的 refresh→403；缺 Key 的模型不下发；`adapters` 不含的模型不下发；数据库与日志里无明文 Key；改密后旧 refresh 失效；备份+主密钥恢复后能解密 |
| B2 管理后台 | `tranapi/admin-ui/` | 5 个列表页 + 表单，同源 Cookie | 截图审查；Key 只显示末 4 位；改模型上游后 revision+1 |
| B3 部署 | `tranapi/deploy/`、VPS | systemd、nginx 站点、certbot、每日 SQLite 在线备份 | 不影响现有站点（部署前后 curl 各站 200）；`https://luminae.wmj.lol/healthz` 200 |
| L1 会话+命令面 | `src-tauri/src/managed/*`、`lib.rs`、`Cargo.toml`、`src/commands/managed.ts`、`src/features/managed/*`、`App.tsx` 登录门；把文本命令从 `commands/ai.rs` 原样搬到 `commands/text.rs` | 5.3 全部命令签名落地（图片/文本/Agent 先 stub），TTL 前合并刷新，403 清会话发事件；refresh 存钥匙串（新依赖 `keyring`），启动静默恢复；登录页+账号面板。追踪弹：登录 → 拉目录 → 前端看到白标模型列表 | 并发 10 个过期请求只刷新 1 次；控制面 403 → 会话清空 + 事件；`PublicSession`/`PublicModel` 序列化结果不含 `api_key`/`base_url`（测试断言）；登录页中英文截图 |
| L2 Rust 图片路由 | `commands/ai.rs`、`ai/providers/*`、`ai/error.rs`、`commands/image.rs` 下载部分 | 按 `public_model_id` 注入路由，换成 `upstream_model_id` 再进 provider；结果 Rust 落盘；错误码化；SQLite 不存 base_url；续查按 revision | 同步与异步都只回本地路径；下载失败不登记成功；revision 变化后不重复提交；SQLite/日志 grep 测试域名为 0 |
| L3 前端图片+BYOK删除 | `settingsStore.ts`、设置页、`availableModels.ts`、`imageProviderRuntime.ts`、`imageGenerationRun.ts`、`ImageEditNode`、`StoryboardGenNode`、`Canvas.tsx`、`useBatchAiFill.ts`、`nodeRegistry.ts`（隐藏视频）、i18n | 删除图片/视频 BYOK 字段与页面；节点用模型自己的比例/分辨率；批量补全走白标 | 不支持编辑的模型连参考图时不可提交；`*-Hight` 类模型只给 1:1；视频节点不在菜单；`settings-storage` 里无 apiKey/baseUrl 字段 |
| L4 Rust 文本+Agent 流 | `commands/text.rs`、`src-tauri/src/managed/agent_stream.rs` | 文本命令走 `openai_chat` 路由；Agent 流经 Channel 转发 SSE，取消表；`reqwest` `stream` | 跨分片的测试 Key/域名不出现在任何 Chunk；cancel 后上游连接关闭；非 2xx 回 `Failed{code}` |
| L5 前端文本/Agent | `textPolishService.ts`、`textGenerationService.ts`、`TextGenerationNode`、`TextModelSelector`、`src/features/agent/infrastructure/*`、`agentModelCapabilities.ts`、`ModelPickers.tsx`、`agentChatTransport.ts`；删除 textApis 字段 | 自定义 `fetch` → `agent_chat_stream`，接 `init.signal`；能力来自目录的 `supports_vision/tools` | 工具调用与 `ask_user` 回填在同一回合接续（MockLanguageModel 测试）；Stop 中止流；无视觉模型时隐藏 view_images |
| L6 加固 | `tauri.conf.json`、`capabilities/*`、`Cargo.toml` features、日志调用点、删未注册 provider、`scripts/check-white-label.mjs` | §4.10 | 正式包按 F12 无反应；扫描脚本对种入测试标记的样本报错、对干净构建通过 |
| G 联调验收 | 无代码 | 真 tranapi（staging）+ 真测试 Key 全链路；独立探针验证 | 登录/改密/停用踢下线/热切换上游；安装包、IPC、日志、SQLite/WAL、导出物白标扫描 0 命中；抓包确认图片流量不经 tranapi |

## 7. 风险与对策

- zntcode 分组 Key 能否跨分组：S1 先答；不行则模型 `group_code` 与 Key 分组必须一致（后台校验）。
- Agent SSE 经 Channel 的吞吐与取消：L4 按块（非逐字节）发送，cancel 通过 request_id 表；S1 提供真实分片样例。
- 节点改用模型级选项可能影响旧分镜流程：L3 覆盖 `StoryboardGenNode` 测试。
- `commands/ai.rs` 2795 行：L1 先搬出文本命令，L2 只动图片部分，避免与 L4 冲突。
- 控制面宕机：已登录员工在 access/route 过期前照常生图；过期后提示“服务暂不可用”，不清本地项目。

## 8. 用户需要做的事（一次性清单）

1. `luminae.wmj.lol` 加 A 记录 → `124.156.230.164`（B3 前）。
2. 在 zntcode 后台给测试建一把小额度 Key（S1 与 G 用），放在本机环境变量，不发进聊天、不进仓库。

## 9. 已定

会话持久化按 §4.3；目标系统 Windows + macOS；tranapi 私有仓库 `mailwmj/tranapi` 已建（2026-11-27）。
