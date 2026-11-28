---
status: accepted
---

# 内置 Agent 的 LLM 请求经 Rust 托管流式通道转发

## 背景

ADR 0002 让内置 Agent 在 WebView 进程内使用 Vercel AI SDK（`ToolLoopAgent` + `@ai-sdk/openai-compatible`）直接驱动画布应用层，早期方案通过 `@tauri-apps/plugin-http` 由 WebView 携带用户自填的文本 API Key 直连上游。

Lumina-E 切换为企业托管模式后，上游 `base_url`、`api_key`、`upstream_model_id`、`extra_headers` 与 `request_profile` 必须严格停留在 Rust 内存，禁止进入 WebView、localStorage、SQLite 或导出物，且正式包需移除 `@tauri-apps/plugin-http` 与宽松 CSP。

## 决策

保留 ADR 0002 中“Agent 循环在 WebView 内用 AI SDK 运行、画布为图片状态唯一真相源”的主体架构，仅替换模型传输层：

1. **自定义 AI SDK `fetch`**：`createOpenAICompatible({ fetch })` 不发起浏览器网络请求，而是携带白标 `public_model_id` 与请求体调用 Tauri 命令 `agent_chat_stream`（通过 `tauri::ipc::Channel<AgentStreamEvent>` 接收 `Head` / `Chunk` / `End` / `Failed`）并将分片封装为标准 `Response(ReadableStream<Uint8Array>)` 交给 AI SDK。
2. **Rust 侧路由与白标边界**：`src-tauri/src/managed/agent_stream.rs` 从 `ManagedState` 读取当前会话路由，按 `request_profile` 组装上游请求并注入鉴权头；对响应执行顶层字段白名单裁剪、将 `model` 改写为 `public_model_id`、将 `id` 改写为本地生成的 `chatcmpl-*`、把非 2xx 与 HTTP 200 内顶层 `error` 帧映射为封闭枚举 `ManagedErrorCode`。
3. **取消与登出中止**：WebView 侧 `AbortSignal` 触发 `agent_chat_cancel(request_id)`，Rust 侧维护取消表并监控会话 epoch，在取消或登出/切换账号时及时关闭上游连接。
4. **能力来自托管目录**：`supports_vision`、`supports_tools` 与 `reasoning_efforts` 直接读取控制面下发的 `PublicModel`，不再在前端按模型名猜测或做探测请求。

## 后果

- 无需重写 AI SDK 工具循环、消息持久化或画布绑定逻辑，同时彻底移除 WebView 侧的上游凭据、直连网络权限与 `@tauri-apps/plugin-http` 依赖。
- 流式响应正文（`choices` 内容）按既有决策不做逐字节关键词替换，只保证顶层字段、模型名、ID 与错误码的白标边界。
