# Lumina-E 系统架构（Architecture）

> 领域术语见 [CONTEXT.md](../CONTEXT.md)；产品边界见 [SPEC.md](SPEC.md)。

## 1. 总体拓扑与代码地图

Lumina-E 采用 **Tauri 2（Rust）+ React/TypeScript（WebView）+ SQLite + 本地 MCP Sidecar** 的桌面端架构，所有外部 AI 请求与企业认证均经 Rust 内存路由发出，WebView 不直连任何上游模型或持有密钥。

| 模块 | 职责 | 核心路径 |
|---|---|---|
| **应用壳与生命周期** | 启动恢复会话、主题/主色注入、唯一窗口关闭守卫（统一 flush 持久化） | [src/App.tsx](../src/App.tsx)、[src/application/windowClose.ts](../src/application/windowClose.ts)、[src/zodConfig.ts](../src/zodConfig.ts) |
| **企业托管前端** | 登录/改密/账号面板、会话与白标目录 store、白标模型映射、封闭错误码文案 | [src/features/managed/](../src/features/managed/)、[src/commands/managed.ts](../src/commands/managed.ts) |
| **项目管理与持久化** | 项目 CRUD、防抖/空闲队列整量保存、独立轻量 viewport 更新、图片池去重编解码 | [src/stores/projectStore.ts](../src/stores/projectStore.ts)、[src/commands/projectState.ts](../src/commands/projectState.ts) |
| **画布域与节点体系** | 节点类型/注册表（单一真相源）、连线校验、工具插件、应用层操作 | [src/features/canvas/domain/](../src/features/canvas/domain/)、[src/features/canvas/application/](../src/features/canvas/application/)、[src/features/canvas/nodes/](../src/features/canvas/nodes/) |
| **画布工具与视图** | 裁剪/标注/切割编辑器与处理服务、节点覆盖层、底部控制条与工具条配置 | [src/features/canvas/tools/](../src/features/canvas/tools/)、[src/features/canvas/ui/](../src/features/canvas/ui/) |
| **模型与 AI 调用网关** | 托管图片目录适配、默认选项归一化、生图/重试/润色/文本生成服务 | [src/features/canvas/models/](../src/features/canvas/models/)、[src/features/canvas/infrastructure/](../src/features/canvas/infrastructure/)、[src/commands/ai.ts](../src/commands/ai.ts) |
| **内置画布 Agent** | AI SDK `ToolLoopAgent`、自定义 IPC `fetch`、工具集、对话线程持久化与来源索引 | [src/features/agent/](../src/features/agent/) |
| **批量裁剪工作台** | 批量裁剪/固定画布领域模型、区域拉伸、并行白标 AI 补全 | [src/features/batch-image-crop/](../src/features/batch-image-crop/) |
| **外部 MCP 桥接** | WebView 快照发布、`CanvasChangeSet` 原子校验应用、独立 TS MCP Sidecar | [src/features/canvas-agent/](../src/features/canvas-agent/)、[canvas-agent/](../canvas-agent/)、[src-tauri/src/canvas_agent.rs](../src-tauri/src/canvas_agent.rs) |
| **设置与国际化** | 设置页（立即写入 store）、中英文语言包 | [src/stores/settingsStore.ts](../src/stores/settingsStore.ts)、[src/i18n/](../src/i18n/) |
| **Rust 托管会话与路由** | 加密会话文件、内存 `ManagedState`（epoch/refresh_gate）、SSE 流转发、用量 Outbox | [src-tauri/src/managed/](../src-tauri/src/managed/) |
| **Rust AI 与画像适配** | 托管任务句柄、`ManagedErrorCode`、按 `request_profile` 组装 `openai`/`gemini` 请求 | [src-tauri/src/ai/](../src-tauri/src/ai/)、[src-tauri/src/commands/ai.rs](../src-tauri/src/commands/ai.rs)、[src-tauri/src/commands/text.rs](../src-tauri/src/commands/text.rs) |
| **Rust 媒体与本地存储** | 图片下载脱敏/裁剪/分镜处理、SQLite `projects.db`、Agent 线程表、日志与清理 | [src-tauri/src/commands/](../src-tauri/src/commands/)、[src-tauri/src/lib.rs](../src-tauri/src/lib.rs) |

## 2. 分层与模块边界

1. **严格单向依赖**：`UI -> Store -> Application -> Infrastructure / Tauri Commands -> Rust -> Persistence / Upstream`。UI 层不直接调用 Tauri 命令或拼装业务持久化；Store 不承担重业务逻辑。
2. **文件规模控制**：舒适区类 `<= 400` 行、脚本 `<= 300` 行；警戒线 `800` 行评估拆分；超过 `1000` 行强制拆分（纯数据定义除外）。
3. **画布与 Agent 解耦**：画布模块不反向依赖 `src/features/agent/`；节点工具条仅通过 `canvasEventBus` 发送事件（`agent/add-references`、`agent/open-origin`），引用/来源只读状态经 `src/features/canvas/application/agentCanvasIndex.ts` 读取。
4. **节点注册单一真相源**：所有节点类型、默认数据、菜单可见性、`connectivity`（端口与 `connectMenu`）和 `agent` 读写白名单统一声明在 [nodeRegistry.ts](../src/features/canvas/domain/nodeRegistry.ts)。菜单与连线推荐列表必须由注册表函数（如 `getConnectMenuNodeTypes`、`getMenuNodeDefinitions`）推导，禁止在 UI 层硬编码类型列表。

## 3. 核心数据流与不变量

### 3.1 企业托管认证与白标目录
- **会话与路由只在 Rust 内存**：`ManagedState` 持有 `access_token`、当前目录与上游路由（`base_url`、`api_key`、`upstream_model_id`、`extra_headers`、`request_profile`、`route.revision`）。
- **加密持久化**：仅 `refresh_token` 与公开账号信息经 AES-256-GCM 写入 `app_data_dir/session.bin`（密钥由本机机器标识 + 固定盐经 HKDF-SHA256 派生）。`epoch` 与 `refresh_gate` 防止登出后并发刷新引发“幽灵复登”。
- **白标 DTO 与封闭错误**：前端仅见 `PublicSession`、`PublicModel`、`PublicJob` 与封闭枚举 `ManagedErrorCode`。控制面地址由编译期环境变量 `LUMINA_CONTROL_PLANE_URL` 注入（默认 `https://luminae.wmj.lol`），HTTP 协议与 `request_profile` 字段以关联控制面仓库 `tranapi`（`../tranapi/docs/contract.md` 与 `../tranapi/docs/model-profiles.md`）为准。

### 3.2 异步生图、续查与结果脱敏
- **托管异步任务模式**：生图统一经 `submit_generate_image_job` -> `get_generate_image_job` / `retry_generate_image_job` / `cancel_generate_image_job` 执行，由 Rust `ManagedTaskHandle` 关联上游任务。
- **最小持久化**：SQLite `ai_generation_jobs` 只保存 `public_model_id`、`route_revision`、`output_scope`、上游 task id（及剥离 origin 后的相对 `status_path`/`result_path`）、状态、错误码与本地结果路径。
- **续查安全校验**：续查先确保已加载 runtime-config；冷启动控制面不可达返回可重试的 `control_plane_unavailable`；路由变更或模型撤回以 `route_changed` 终结，绝不以新路由查询或重提交旧任务。
- **结果落盘与作用域**：Rust 下载结果图时使用自定义重定向策略（跨 origin 清空敏感头），剥离 PNG/JPEG 等非像素元数据后以白标命名原子写入；`Project(id)` 写入项目目录，`BatchCrop(batch_id)` 写入独立会话目录避免被项目保存时的 `prune` 误删。

### 3.3 润色、文本生成与内置 Agent 流
- **润色与文本节点**：前端通过 [textPolishService.ts](../src/features/canvas/infrastructure/textPolishService.ts) 等调用 `polish_text` / `generate_text`，传 `public_model_id`；Rust 侧组装 `openai_chat` 请求并对最终字符串做当前路由 Key 与 host 脱敏。
- **内置 Agent 流式转发**：AI SDK 运行在 WebView 进程内，通过自定义 `fetch` 经 `agent_chat_stream` / `agent_chat_cancel` 与 Tauri `Channel` 转发请求；Rust 侧执行顶层字段白名单、重写 `model` 与 `id`、将非 2xx 及 HTTP 200 内 `error` 帧映射为 `ManagedErrorCode`（详见 [ADR 0002](adr/0002-built-in-agent-runs-in-webview-with-ai-sdk.md)、[ADR 0003](adr/0003-built-in-agent-routes-llm-through-rust-managed-stream.md)）。
- **画布为图片真相源**：Agent 消息仅存节点 ID，不保存任何 base64；工具只调用画布应用层产出新节点。

### 3.4 持久化与性能边界
- **目录与数据库**：项目创建时生成 `{projectDir}/_project.json`、`uploads/`、`outputs/{images,videos}/`；核心状态存在 `app_data_dir/projects.db`（SQLite WAL）。
- **双通道保存**：整量快照（`upsert_project_record`）走防抖 + idle 调度；视口快照（`update_project_viewport_record`）走独立轻量队列与 epsilon 阈值去抖；拖拽过程不写盘。
- **图片池与分级渲染**：`imagePool + __img_ref__:<index>` 对 `imageUrl`、`previewImageUrl`、`referenceImageUrl` 及分镜帧同步编解码；普通渲染用 `previewImageUrl`，放大/参考优先用 `referenceImageUrl`，查看/导出/编辑用 `imageUrl`。
- **SQLite 自愈**：修改 `projects` 等表结构时必须在 `ensure_projects_table` 中以 `PRAGMA table_info` + `ALTER TABLE` 自愈。
- **唯一关闭守卫**：仅 `App.tsx` 注册一个 `onCloseRequested` 监听，放行后统一 flush 项目、画布与 Agent 线程持久化再销毁窗口。

### 3.5 用量上报 Outbox
- [src-tauri/src/managed/usage.rs](../src-tauri/src/managed/usage.rs) 在本地维护 `managed_usage_outbox` SQLite 表，记录按 `key_id` 归因的图片生图终态用量并批量退避上报控制面。

## 4. 扩展流程

- **新增 AI 模型**：由管理员在 `tranapi` 后台配置白标信息与 `request_profile`，客户端动态生效，无需改代码或发版；仅新增协议适配器时才修改 [src-tauri/src/ai/providers/](../src-tauri/src/ai/providers/) 并补充差异测试与白标扫描。
- **新增画布工具**：`tools/types.ts` 声明能力 -> `tools/builtInTools.ts` 注册 -> `ui/tool-editors/` 新增编辑器 -> `application/toolProcessor.ts` 接入执行（产出新节点）。
- **新增画布节点**：`domain/canvasNodes.ts` 增类型 -> `domain/nodeRegistry.ts` 注册定义 -> `nodes/index.ts` 注册组件 -> 验证连线/删除/解组/历史/工具条与控制条复用。
- **新增 Agent 工具**：`domain/agentTools.ts` 定义 schema -> `application/tools/` 实现 -> `canvasAgent.ts` 与 `agentInstructions.ts` 注册说明 -> `AgentMessageParts.tsx` 与 i18n 渲染 -> `MockLanguageModelV4` 测试。

## 5. 单向门决策索引

- 业务与交付边界决策：[decisions.md](agents/decisions.md)
- 外部 MCP 桥接拓扑：[ADR 0001](adr/0001-bridge-external-agents-through-mcp.md)
- 内置 Agent 进程内 AI SDK 运行与画布真相源：[ADR 0002](adr/0002-built-in-agent-runs-in-webview-with-ai-sdk.md)
- 内置 Agent 经 Rust 托管流式通道转发：[ADR 0003](adr/0003-built-in-agent-routes-llm-through-rust-managed-stream.md)
