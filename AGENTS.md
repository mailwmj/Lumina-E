# AGENTS.md

## 1. 项目目标与技术栈

- 产品目标：Lumina-E 企业托管版，基于节点画布进行图片上传、AI 图片生成与编辑、提示词润色、文本生成、分镜创作与内置 Agent 协作（视频节点一期隐藏）。
- 前端：React + TypeScript + Zustand + @xyflow/react + TailwindCSS。
- 后端：Tauri 2 + Rust（命令式接口）+ SQLite（rusqlite，WAL）。
- 关键原则：解耦、可扩展、可回归验证、自动持久化、白标隔离、交互性能优先。

## 2. 代码库浏览顺序

建议按以下顺序理解项目：

1. 入口与全局状态
- `src/App.tsx`
- `src/stores/projectStore.ts`
- `src/stores/canvasStore.ts`

2. 画布主流程
- `src/features/canvas/Canvas.tsx`
- `src/features/canvas/domain/canvasNodes.ts`
- `src/features/canvas/domain/nodeRegistry.ts`
- `src/features/canvas/NodeSelectionMenu.tsx`

3. 节点与覆盖层
- `src/features/canvas/nodes/*.tsx`
- `src/features/canvas/nodes/ImageEditNode.tsx`
- `src/features/canvas/nodes/VideoGenNode.tsx`（视频生成：单图/首尾帧）
- `src/features/canvas/nodes/VideoResultNode.tsx`（视频结果展示）
- `src/features/canvas/nodes/GroupNode.tsx`
- `src/features/canvas/ui/SelectedNodeOverlay.tsx`
- `src/features/canvas/ui/NodeActionToolbar.tsx`
- `src/features/canvas/ui/NodeToolDialog.tsx`
- `src/features/canvas/ui/nodeControlStyles.ts`
- `src/features/canvas/ui/nodeToolbarConfig.ts`

4. 工具体系（重点）
- `src/features/canvas/tools/types.ts`
- `src/features/canvas/tools/builtInTools.ts`
- `src/features/canvas/ui/tool-editors/*`
- `src/features/canvas/application/toolProcessor.ts`

5. 企业托管、白标目录与上游适配
- `src/features/managed/*`（托管会话、白标模型目录、登录/改密/账号面板）
- `src/commands/managed.ts`、`src/commands/ai.ts`
- `src/features/canvas/models/types.ts`、`availableModels.ts`、`imageGenerationOptions.ts`
- `src-tauri/src/managed/*`（控制面客户端、会话文件加密持久化、Agent 流式转发）
- `src-tauri/src/ai/mod.rs`、`src-tauri/src/ai/error.rs`、`src-tauri/src/ai/providers/{openai,gemini,image_input}.rs`（按控制面下发的 `request_profile` 组装上游请求）

6. Tauri 命令与持久化
- `src/commands/*.ts`
- `src/commands/projectState.ts`
- `src-tauri/src/commands/*.rs`
- `src-tauri/src/commands/project_state.rs`
- `src-tauri/src/lib.rs`

## 3. 开发工作流

1. 明确变更范围
- 先界定是 UI 变更、节点行为变更、工具逻辑变更、模型适配变更，还是持久化/性能变更。

2. 沿着数据流改动
- UI 输入 -> Store -> 应用服务 -> 基础设施（命令/API）-> 持久化。
- 禁止跨层“偷改”状态；尽量只在对应层处理对应职责。

3. 小步提交与即时验证
- 每次改动后做轻量检查（见第 6 节），通过后再继续。

4. 最后做一次完整构建
- 在功能收尾或大改合并前运行完整构建。

5. 发布快捷口令
- 当用户明确说“推送更新”时，默认执行一次补丁版本发布：基于上一个 release/tag 自动递增 patch 版本号，汇总代码变动生成 Markdown 更新日志，完成版本同步、发布提交、annotated tag 与远端推送；如用户额外指定 minor/major 或自定义说明，则按用户要求覆盖默认行为。
- 自动生成的更新日志正文只保留 `## 新增`、`## 优化`、`## 修复` 等二级标题分组与对应列表项；不要额外输出 `# vx.y.z` 标题、`基于某个 tag 之后的若干提交整理` 说明或 `## 完整提交` 区块，空分组可省略。

## 4. 架构与解耦标准

### 4.1 依赖与边界

- 模块间优先依赖接口/类型，不直接依赖具体实现细节。
- 跨模块通信优先使用事件总线或明确的 service/port。
- 展示层（UI）不直接耦合基础设施层（Tauri/API 调用）；通过应用层中转。

### 4.2 单一职责

- 一个文件只做一个业务概念；无法用三句话说清职责就应拆分。
- 工具 UI、工具数据结构、工具执行逻辑应分离（已采用：editor / annotation codec / processor）。

### 4.3 文件规模控制

- 舒适区：类 <= 400 行，脚本 <= 300 行。
- 警戒线：800 行，必须评估拆分。
- 强制拆分：1000 行（纯数据定义除外）。

### 4.4 层间通信

- 使用 DTO/纯数据对象，避免双向引用。
- Store 不应直接承担重业务逻辑；业务逻辑放应用层。

### 4.5 AI 托管异步任务模式

- AI 生图任务统一通过托管命令 `submit_generate_image_job` -> `get_generate_image_job` / `retry_generate_image_job` / `cancel_generate_image_job` 执行，由 Rust 侧 `ManagedTaskHandle` 关联上游任务。
- `ai_generation_jobs` 只保存 `public_model_id`、`route_revision`、`output_scope`、上游 task id（及剥离 origin 后的相对 `status_path`/`result_path`）、状态、错误码与本地结果路径，禁止落盘上游域名、密钥或原始报错。
- 续查时先校验当前会话路由与 `route_revision`：路由变更或模型撤回返回 `route_changed` 且不重复提交；冷启动控制面不可达返回可重试的 `control_plane_unavailable`。
- 参考：`src-tauri/src/ai/mod.rs` 中的 `ManagedTaskHandle`、`ManagedTaskSubmission`、`ManagedTaskPollResult` 与 `src-tauri/src/commands/ai.rs`。

### 4.6 节点注册单一真相源

- 节点类型、默认数据、菜单展示、连线能力统一在 `domain/nodeRegistry.ts` 声明，不在 `Canvas.tsx` / `canvasStore.ts` 重复硬编码。
- `connectivity` 为连线能力配置源：
  - `sourceHandle` / `targetHandle`：是否具备输入输出端口。
  - `connectMenu.fromSource` / `connectMenu.fromTarget`：从输出端或输入端拉线时，是否允许出现在“创建节点菜单”。
- 菜单候选节点必须由注册表函数统一推导（如 `getConnectMenuNodeTypes`），禁止在 UI 层手写类型白名单。
- 内部衍生节点（如切割结果 `storyboardSplit`、导出节点）默认 `connectMenu` 关闭，只能由应用流程自动创建。

### 4.7 润色服务架构

- 图片/分镜节点与文本生成节点均调用控制面下发的白标文本模型（`capability === 'text'`，传 `public_model_id`）；员工不在客户端配置 `base_url` 或 `api_key`。
- 设置页分别维护 `imagePolishConfig`（图片/分镜润色）与 `textPolishConfig`（文本节点润色），各含 `publicModelId`、`reasoningEffort` 与系统提示词模板 `prompt`；节点只触发润色，不持有上游连接配置。
- 前端入口为 `src/features/canvas/infrastructure/textPolishService.ts`，通过 Tauri 命令 `polish_text`（`src-tauri/src/commands/text.rs`）由 Rust 内存路由转发至上游 `openai_chat` 端点，并对返回文本做当前路由密钥与域名脱敏。
- 视频节点一期隐藏，其润色与生成托管化留待二期处理。

### 4.8 文档边界

- 本文档定位为“技术开发规范文档”，优先记录稳定的架构约束、分层规则、扩展流程、验证标准。
- 不记录易变的具体 UI 操作步骤、临时交互文案或产品走查细节（这些应放在需求文档/设计稿/任务说明中）。
- 当实现变化仅影响交互细节而不影响技术约束时，可不更新本文档。

### 4.9 内置 Agent

- 代码在 `src/features/agent/`（domain / application / infrastructure / stores / ui），决策见 `docs/adr/0002-built-in-agent-runs-in-webview-with-ai-sdk.md` 与 `docs/adr/0003-built-in-agent-routes-llm-through-rust-managed-stream.md`。内置 Agent 在进程内调用画布应用层，不经过 `canvas-agent` 的 MCP 桥接；LLM 请求经自定义 AI SDK `fetch` 通过 Rust `agent_chat_stream` / `agent_chat_cancel` 与 Tauri IPC `Channel` 转发，不从 WebView 直连上游。
- 工具只调用画布应用层（`applyAgentChangeSet`、`runImageGenerationNodes`、`buildCanvasAgentNodeImages`、`importCanvasAgentImages` 等），不直接拼装节点或改写 store 字段；生成和修改始终产出新节点，原图不被覆盖。
- 画布是图片状态的唯一真相源：消息只存节点 ID，图片卡片渲染时读节点实时状态。消息不保存任何 base64，持久化统一经过 `agentThreadRepository` 的序列化。
- 画布不依赖 agent 模块：节点工具条只发布 `canvasEventBus` 事件（`agent/add-references`、`agent/open-origin`），引用和来源状态从 `canvas/application/agentCanvasIndex.ts` 读取。
- 每轮额度从对话记录推导；用户明确要求的张数在发送时解析写入消息 metadata，不由模型自报。
- 新增工具：
  1. 在 `domain/agentTools.ts` 定义 zod 输入 schema 和输出类型。
  2. 在 `application/tools/` 新建一个文件实现。需要用户作答的工具不写 `execute`，由面板通过 `addToolOutput` 回填。
  3. 在 `application/canvasAgent.ts` 注册并按需加入 `activeTools`，在 `agentInstructions.ts` 写明使用时机。
  4. 在 `ui/AgentMessageParts.tsx` 渲染对应的消息 part，文案放在 `agent.*`。
  5. 用 `ai/test` 的 `MockLanguageModelV4` 写覆盖业务意图的测试，参考 `agentChatTransport.test.ts`。

### 4.10 企业托管模式与白标红线

- **会话与路由只在 Rust 内存**：登录态、刷新令牌（AES-256-GCM 加密会话文件持久化）与上游路由（`base_url`、`api_key`、`upstream_model_id`、`extra_headers`、`request_profile`）统一由 `src-tauri/src/managed/` 持有；控制面地址由编译期环境变量 `LUMINA_CONTROL_PLANE_URL` 注入（默认 `https://luminae.wmj.lol`），正式包忽略运行期覆盖。
- **白标 DTO 与封闭错误码**：前端仅见 `PublicSession`、`PublicModel`、`PublicJob` 与封闭枚举 `ManagedErrorCode`；上游密钥、域名、供应商名、真实模型名及原始报错不得进入 WebView、localStorage、SQLite、日志、项目文件、导出图片元数据或安装包。
- **正式包加固**：应用标识 `lol.wmj.luminae`，移除 `devtools` feature 与 `@tauri-apps/plugin-http`，关闭 `withGlobalTauri`，启用严格 CSP（前端入口通过 `src/zodConfig.ts` 配置 `z.config({ jitless: true })` 避免触发 `unsafe-eval`），日志统一写入 `app.path().app_log_dir()` 下 `lumina.log`（默认级别 `info`）。
- **白标防回归**：使用 `npm run check:white-label -- <paths...>`（`scripts/check-white-label.mjs`，支持 UTF-8 与 UTF-16LE 字节级大小写无关扫描）校验 `dist/` 与二进制产物；`scripts/white-label-allowlist.json` 保持 `[]`（脚本强制 0 命中过期条目报错，allowlist 只允许缩小、不得回扩）。

## 5. UI/交互规范

- 复用统一 UI 组件：`src/components/ui/primitives.tsx`。
- 风格统一使用设计变量和 token（`index.css`），避免散落硬编码样式。
- 输入框、工具条、弹窗保持与节点对齐，交互动画保持一致。
- 节点底部控制条（模型/比例/生成/导出等）尺寸样式统一从 `src/features/canvas/ui/nodeControlStyles.ts` 引用，禁止在各节点散落硬编码一套新尺寸。
- 节点工具条（NodeToolbar）位置、对齐、偏移统一从 `src/features/canvas/ui/nodeToolbarConfig.ts` 引用；禁止通过 `left/translate` 等绝对定位覆盖跟随逻辑。
- 选中覆盖层 `SelectedNodeOverlay` 只承载轻量通用覆盖能力（如工具条），节点核心业务输入区应内聚到节点组件本体（例如 `ImageEditNode`）。
- 对话框支持“打开/关闭”过渡，避免突兀闪烁。
- 设置页改动即时写入 store（无保存按钮）；文本输入统一用 `SettingsTextInput` / `SettingsTextArea`（失焦、回车或卸载时提交），因为 store setter 会 trim/规范化，逐键写入会改写用户正在输入的内容。
- 明暗主题要可读，避免高饱和蓝色抢占焦点（导航图已优化为灰黑系）。
- 快捷键应避开输入态（`input/textarea/contentEditable`）避免误触。
- Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.

## 6. 命令与验证

### 6.1 常用开发命令

```bash
# 前端开发
npm run dev

# Tauri 联调
npm run tauri dev

# 自动发布（默认建议配合 docs/releases/vx.y.z.md 使用）
npm run release -- patch --notes-file docs/releases/v0.2.1.md
```

### 6.2 快速检查（优先执行）

```bash
# TS 类型检查
npx tsc --noEmit

# Rust 快速检查
cd src-tauri && cargo check
```

### 6.3 测试命令

```bash
# 前端单元测试
npx vitest run
```

### 6.4 收尾检查

```bash
# 前端完整构建
npm run build

# 白标产物扫描（dist 与 release 二进制）
npm run check:white-label -- dist

# 触发一次正式发布（会同步版本、提交、打 tag、推送）
npm run release -- patch --notes-file docs/releases/v0.2.1.md
```

说明：
- 日常迭代不要求每次都完整打包，先走 `tsc --noEmit` + 关键路径手测。
- 影响打包、依赖、入口、持久化、Tauri 命令时，再执行完整构建。
- `@tauri-apps/*` npm 包与对应 Rust crate 必须同 major.minor，升级时一起升（`tauri build` 会校验，不一致直接失败）。
- 发布说明优先落到 `docs/releases/vx.y.z.md`，再通过 `npm run release` 或“推送更新”口令触发发布。
- `docs/releases/vx.y.z.md` 的默认格式同样只保留二级标题分组和列表正文，不写额外总标题、范围说明和完整提交清单。

## 7. 性能实践

- 禁止在拖拽每一帧执行重持久化或重计算。
- 节点拖拽中不要写盘；拖拽结束再保存（项目已按该策略优化）。
- 大图片场景避免重复 `dataURL` 转换；普通画布渲染使用 `previewImageUrl`，放大检查与模型参考优先使用受限高清资产 `referenceImageUrl`，缺失时回退 `imageUrl`；查看器、下载与原图编辑仍使用 `imageUrl`。
- 项目整量持久化（nodes/edges/history）使用防抖 + 空闲调度（idle callback）队列，避免与交互争用主线程。
- viewport 持久化走独立轻量队列与独立命令（`update_project_viewport_record`），不要回退到整项目 upsert。
- 视口更新要做归一化与阈值比较（epsilon），过滤微小抖动写入。
- 优先使用 `useMemo/useCallback` 控制重渲染；避免把大对象直接塞进依赖导致抖动。
- 画布交互优先“流畅”而非“实时全量持久化”，可使用短延迟合并保存。

## 8. 模型与工具扩展规范

### 8.1 新模型接入

- 企业版模型由控制面（tranapi）管理后台统一配置，客户端**不再**维护按模型分文件的静态模型清单。
- 接入与现有 4 类 adapter（`openai_image`、`openai_image_async`、`gemini_image`、`openai_chat`）兼容的新模型时，只需在后台配置白标信息（`public_model_id`、`display_name`、`capability`、`supports_edit`、`max_reference_images`、`supports_vision`、`supports_tools`、`reasoning_efforts`、`options`、`request_profile`）并绑定供应商与密钥，客户端通过 `managed_catalog` 动态生效，无需发版。
- 仅当需要新增协议适配器或扩展 `request_profile` 字段时，才在 `src-tauri/src/ai/providers/` 或 `src-tauri/src/managed/` 改动 Rust 代码，并补充覆盖请求构造的差异测试与白标扫描验证。

### 8.2 视频节点体系（一期隐藏）

- 企业版一期仅开放图片与文本工作流，视频与音频节点在画布菜单、`connectMenu`、`agent.creatable` 及设置页均已隐藏，Rust 侧旧视频取消与 TOS 上传命令已移除。
- 前端既有视频节点组件与 `videoApis` 状态结构暂留（预设 `baseUrl` 为空，不得调用已删除的 Rust 命令），二期再做企业托管化接入。

### 8.3 新工具接入

1. 在 `tools/types.ts` 声明能力（如 editor kind）。
2. 在 `tools/builtInTools.ts` 注册插件。
3. 在 `ui/tool-editors/` 新增对应编辑器。
4. 在 `application/toolProcessor.ts` 接入执行逻辑。
5. 保证产物仍走“处理后生成新节点”链路，不覆盖原节点。

### 8.4 新节点接入

1. 在 `domain/canvasNodes.ts` 增加类型与数据结构（必要时增加类型守卫）。
2. 在 `domain/nodeRegistry.ts` 注册定义：`createDefaultData`、`capabilities`、`connectivity`。
3. 在 `nodes/index.ts` 注册渲染组件。
4. 明确手动创建策略：
   - 可手动创建：配置 `connectMenu.fromSource/fromTarget`。
   - 仅流程创建：关闭 `connectMenu`，由工具/应用服务触发。
5. 如新增分组/父子节点行为，必须同步验证删除、解组、连线清理与历史快照。
6. 节点内控制条优先复用 `nodeControlStyles.ts` 里的统一尺寸 token；若需特化，基于统一 token 小幅覆盖，不新建一整套尺寸体系。
7. 节点工具条必须复用 `nodeToolbarConfig.ts`，并验证两点：
   - 拖拽节点时工具条随节点同步移动。
   - 多种节点尺寸下工具条仍保持相对居中（不出现固定在画布某处的情况）。

## 9. 持久化规范

### 9.1 项目文件夹结构

每个项目创建时自动生成目录结构：

```text
{projectDir}/
├── _project.json
├── uploads/
└── outputs/
    ├── images/
    └── videos/
```

项目目录通过 `create_project_dirs` 创建，删除项目时同步清理。

- 项目数据通过 `projectStore` 自动持久化，不要求手动保存。
- 窗口关闭只由 `App` 注册一个 `onCloseRequested` 监听器，始终拦截默认销毁；工作台通过关闭守卫决定是否继续，放行后统一 flush 持久化并销毁窗口，禁止工作台另行注册关闭监听器。
- 重启默认进入项目页；进入项目时恢复上次 viewport。
- 当前持久化后端为 SQLite，库文件位于 Tauri `app_data_dir/projects.db`。
- `projects` 表核心字段：`nodes_json`、`edges_json`、`viewport_json`、`history_json`、`node_count`。
- 前端持久化采用双通道：
  - 整项目快照：`upsert_project_record`（防抖 + idle 调度）。
  - 视口快照：`update_project_viewport_record`（轻量更新、独立防抖）。
- 图片字段通过 `imagePool + __img_ref__:<index>` 做去重编码；`imageUrl`、`previewImageUrl`、`referenceImageUrl` 及分镜帧中的同名字段必须同步编码/解码映射。
- 变更 SQLite 表结构时：
  - 必须在 `ensure_projects_table` 中做自愈（`PRAGMA table_info` + `ALTER TABLE`）。
  - 开发阶段可不兼容旧的临时草稿格式，但不能破坏当前 `projects.db` 的基本可读性。

## 10. 提交前检查清单

- 功能路径可用（至少手测 1 条主路径 + 1 条异常路径）。
- 无明显性能回退（拖拽、缩放、输入响应）。
- 轻量检查通过：`npx tsc --noEmit`，Rust 改动则 `cargo check`。
- 大改或发布前：`npm run build`。
- 如为正式发布，确认 `docs/releases/vx.y.z.md` 已更新，并与本次 tag/版本号一致。
- 新增约束/行为变化需同步更新文档。

## 11. i18n 规范

- i18n 入口：`src/i18n/index.ts`
- 语言文件：`src/i18n/locales/zh.json`、`src/i18n/locales/en.json`
- 组件中统一使用 `useTranslation()` + `t('key.path')`，避免硬编码中英文文案。

### 11.1 Key 命名

- 使用模块化层级命名：`project.title`、`node.menu.uploadImage`、`common.save`。
- 避免把中文句子直接作为 key；key 必须稳定、可复用、可检索。
- 通用文案优先放 `common.*`，页面专属文案放对应模块前缀。

### 11.2 新增文案流程

1. 先在 `zh.json` 增加新 key。
2. 同步在 `en.json` 增加相同 key（不要缺语言键）。
3. 代码里只引用 key，不写 fallback 字面量。

### 11.3 动态值与复数

- 动态值用插值：`t('xxx', { count, name })`。
- 数量相关场景使用 i18next 复数规则，不手写字符串拼接。
- 数字/时间等先格式化，再传给 `t`。

### 11.4 最低验证

- 切换中英文后，不出现未翻译 key 泄露（例如直接显示 `project.title`）。
- 新增 key 在中英语言包均存在。
- 关键按钮、提示、错误文案在两种语言下都可读不截断。

## 12. Agent skills

### Issue tracker

Issues and specs for this repo live in GitHub Issues at `mailwmj/Lumina`; use `gh`
with the explicit `--repo mailwmj/Lumina` flag. See `docs/agents/issue-tracker.md`.

### Triage labels

Use `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix`.
See `docs/agents/triage-labels.md`.

### Domain docs

This is a single-context repository. Read the root `CONTEXT.md` and relevant
`docs/adr/` files when they exist. See `docs/agents/domain.md`.

### 任务卡

lead 以任务卡派工，派工配置见 `docs/agents/DISPATCH.md`，项目教训见 `docs/agents/lesson.md`，用户决策见 `docs/agents/decisions.md`。卡片的范围、验收和停止条件优先于本文件的一般约定。完成整张卡再回复；最后回复和报告按卡片 `[交付]` 执行。

---

如与用户明确要求冲突，以用户要求优先；如与运行时安全冲突，以安全优先。
