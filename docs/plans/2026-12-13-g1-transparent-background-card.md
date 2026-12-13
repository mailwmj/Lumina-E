# G-1 透明底出图与抠图（客户端侧）

> 跨仓卡。控制面侧（契约字段、后台校验、文档）在本仓同级 `../tranapi` 的 `docs/plans/g1-transparent-background-card.md` 里，由 `tranapi` 自己的卡完成；本文件只派客户端侧工作。
> 依赖：`tranapi` G-1 分支 `card/G1-transparent-background`（提供 `image.options.supports_transparent_background`）。客户端读该分支的 `../tranapi/docs/contract.md` 与 `../tranapi/docs/model-profiles.md` 作为契约基准。
> 服务端侧完整卡片（含 tranapi 验收与线上配置步骤）：`../tranapi/docs/plans/g1-transparent-background-card.md`。
> 不在本卡范围：蒙版编辑（`referenceType: MASK`）、拆图层多输出、`task: UPSCALE`（分别留给 G-2 / G-3 / G-4）。

---

## G-1c 客户端：透明背景开关、Gemini 原生字段与 alpha 管线

**[角色]** 你是 Lumina-E 客户端实现者，负责把控制面新增的「支持透明背景」能力变成节点开关，落到 Gemini 原生请求体，并保证返回图的 alpha 不丢。

**[边界]** 只在本卡 worktree 内工作。不加依赖；不改编排/Agent 转发；不改 `openai_image*` 的出图协议（只加拦截）；不做蒙版、拆层、放大；不改 `request_profile` 既有字段语义；不碰生产库。

**[背景]** 先读（以 `git show origin/main:<path>` 为准）：本仓 `AGENTS.md`、`docs/agents/decisions.md`、`docs/agents/domain.md`；`../tranapi` 的 G-1 分支 `docs/contract.md`（`runtime-config` 的 `options`）与 `docs/model-profiles.md` §1。代码：`src-tauri/src/managed/types.rs`（`PublicImageModelOptions`，237 行）、`src-tauri/src/commands/ai.rs`（`ImageJobInput` 67 行、`submit_generate_image_job_with_env` 844 行）、`src-tauri/src/ai/mod.rs`（`ManagedImageRequest` 12 行）、`src-tauri/src/ai/providers/gemini.rs`（`build_request_body` 53 行）、`src-tauri/src/ai/providers/openai.rs`（`submit_managed_openai_image`）、`src-tauri/src/commands/image.rs`（`strip_image_metadata` 528 行、`download_and_prepare_generated_image` 800 行、`encode_image_display_tiers` 约 127 行）、`src/commands/managed.ts`、`src/commands/ai.ts`、`src/features/managed/managedModelMapping.ts`、`src/features/canvas/models/types.ts`、`src/features/canvas/models/availableModels.ts`、`src/features/canvas/infrastructure/tauriAiGateway.ts`、`src/features/canvas/nodes/ImageEditNode.tsx`、`src/features/canvas/nodes/StoryboardGenNode.tsx`。

上游已实测（2026-12-13，不用重测）：`gemini-nano-banana-3` 在 `generationConfig.imageConfig.background: "TRANSPARENT"` 下返回 **RGBA PNG**（2720x1530，73% 像素 alpha=0、26% 不透明、0.7% 半透明过渡）；参考图 part 追加同级字段 `"imageMetadata": {"referenceType": "BASE_IMAGE"}` 时抠图成立；`gemini-3.1-flash-image-preview` 接受同一参数但返回 **JPEG（无 alpha）**——所以开关的显隐必须由模型能力字段决定，不能按 `adapter_type` 判断。

**[目标]** 模型声明支持透明背景时，图片生成/编辑节点出现开关；开启后 Gemini 原生请求带 `background: "TRANSPARENT"`（带参考图时每个 part 带 `referenceType: "BASE_IMAGE"`），关闭时请求体与改动前逐字节一致；返回图从落盘到画布预览全程保留 alpha。

**[范围]**（估算 ≤260 行）
- 能力下发：`src-tauri/src/managed/types.rs` 的 `PublicImageModelOptions` 与 `src/commands/managed.ts` 的同名接口增加 `supports_transparent_background: bool`（Rust 侧 `#[serde(default)]`，键名即 snake_case，缺省 `false`）；`src/features/canvas/models/types.ts` 的 `ImageModelDefinition` 增加 `supportsTransparentBackground: boolean`，由 `src/features/managed/managedModelMapping.ts` 填充（缺省 `false`）。
- 请求透传：`ImageJobInput` 与 `ManagedImageRequest` 增加 `transparent_background: bool`（`#[serde(default)]`），`submit_generate_image_job_with_env` 原样带入；`src/commands/ai.ts`、`src/features/canvas/infrastructure/tauriAiGateway.ts` 与 `ImageEditNode`/`StoryboardGenNode` 等提交点补该字段（取模型能力 + 用户勾选，未勾选为 `false`）。
- Gemini 适配器（`build_request_body`）：`transparent_background` 为真 → `generationConfig.imageConfig` 写 `"background": "TRANSPARENT"`；为假不写；带参考图且为真 → 每个参考图 part 追加 `"imageMetadata": {"referenceType": "BASE_IMAGE"}`（与 `inlineData` 同级）。`responseModalities` 保持 `["TEXT","IMAGE"]`。
- OpenAI 适配器（`submit_managed_openai_image`）：`transparent_background` 为真 → `non_retryable InvalidInput`，不发上游请求。
- UI：图片生成/编辑节点在分辨率、比例控件旁加「透明背景」开关，仅在 `supportsTransparentBackground` 为真时渲染，默认关闭；状态进节点数据并随任务提交；切换模型后新模型不支持则复位为关闭。
- 图片管线：验证并（如需要）修正 alpha 保留——`strip_image_metadata` 后 PNG 仍为 RGBA；`encode_image_display_tiers` 在 `source.color().has_alpha()` 时保持 PNG 且不丢 alpha；画布/预览对含 alpha 的图用棋盘格背景渲染（禁止把透明区渲染成黑或白）。只修「生成结果」链路，不动其它业务路径。
- 文档：`docs/agents/tracker.md` 记录本次契约新增；`docs/agents/domain.md` 若有模型能力词条则同步一行。

**[步骤]**
1. 先写 Rust 侧失败测试（请求体形状），再改适配器与透传字段。
2. 前端映射与开关、提交点接线。
3. 管线 alpha 测试与画布渲染检查。
4. 自检：`npm run verify`、`cd src-tauri && cargo test`（`CARGO_TARGET_DIR=/home/mir/.cache/lumina-e-target CARGO_BUILD_JOBS=6`）；有界面改动时截图。

**[验收]**（每条写成测试或截图证据，报告里给名称）
1. 请求体：`transparent_background` 为真 → mock 上游收到的 JSON 里 `generationConfig.imageConfig.background == "TRANSPARENT"`；为假 → body 与改动前深相等（无 `background`、无 `imageMetadata`）。
2. 抠图：为真且带 2 张参考图 → 两个 part 都有 `imageMetadata.referenceType == "BASE_IMAGE"`，`inlineData.data` 仍是裸 base64（无 `data:` 前缀）。
3. OpenAI 防护：`openai_image*` 路由收到 `transparent_background: true` → 任务 `invalid_input` 失败，mock 上游调用 0 次。
4. 能力门控：不带 `supports_transparent_background` 的模型映射为 `false` 且节点不渲染开关；带该字段则为 `true` 且渲染。
5. 切模型：从支持的模型切到不支持时开关自动关闭，提交的 `transparent_background` 为 `false`。
6. alpha 落盘：合成 RGBA PNG（含 50% alpha 区域）走「下载 → strip → display tiers」，落盘与档位文件均保持 PNG + alpha，透明区像素值不变。
7. 渲染：含 alpha 的生成结果在画布与查看器中以棋盘格显示透明区（截图）。
8. 白标：`npm run check:white-label -- dist` 0 命中；`npm run verify` 与 `cargo test` 全绿。

**[停止条件]** 同一验收项 3 种方法都失败即停并报告；不改验收、不跳检查、不用 sleep/重试凑通过；不为通过测试改动 `strip_*` 的其它格式行为。范围外既有检查失败：提交已完成工作后以 NEEDS-INPUT 停止。

**[交付]** 分支 `card/G1-transparent-background`，Conventional Commits，不加 `Co-Authored-By`。证据写 `.reports/G1c.md`（改动文件:行、测试名、请求体前后对比、截图路径）。最后回复首词 DONE / PARTIAL / NEEDS-INPUT / STUCK，结论 + 提交哈希 + 每条验收一行 + 遗留项，≤1200 字。

**[上线顺序]**（Lead 执行）
1. `tranapi` 侧合入并部署。
2. 生产把 `gemini-nano-banana-3-backup`（现 `id 43`）的 `options` 补 `"supports_transparent_background": true` 并 `preview-config` 确认下发。
3. 客户端发版；未发版前该字段对客户端是未知键，按缺省 `false` 处理，不影响现有出图。
4. 只有实测出 alpha 的模型才置 `true`（当前仅 `gemini-nano-banana-3`，`gemini-3.1-flash-image-preview` 返回 JPEG，不得置 `true`）。

---

## 公共条款（附在每张卡末尾）

- 只在本卡的 worktree 内工作；不检查本机网络、仓库外文件或系统信息；回复和文件里不写机器细节；缺工具或事实时提问。
- 先读：仓库根 `AGENTS.md`（以 `git show origin/main:AGENTS.md` 为准，不以本分支为准）；规则以 `npm run verify` 的检查为准。
- 不新增卡片未点名的依赖；不加卡片接口以外的抽象；主代码中不写仅测试用的代码；用平台标准组件，自定义需写明理由。超过估算行数约 1.5 倍时先简化再交付。
- 白标红线：上游 Key、上游域名、供应商名、真实模型名、上游原始报错不得出现在 WebView、日志、SQLite、项目文件、导出物和提交的测试样例里。测试中用 `test-key-SENTINEL-<随机>`、`upstream.invalid` 这类标记，并断言它们不出现。
- Rust 构建使用 `CARGO_TARGET_DIR=/home/mir/.cache/lumina-e-target CARGO_BUILD_JOBS=6`；长命令同步运行并给足超时。
- 不运行 `npm run dev`/`tauri dev`，除非本卡写明。
- 详细证据写到 `.reports/<卡号>.md`（该目录已 gitignore，不得 `git add -f` 提交）；最后回复首词为 DONE / PARTIAL / NEEDS-INPUT / STUCK，随后结论、提交哈希、每条验收一行、遗留项，≤1200 字。
- 结束前停止本会话启动的后台进程，只删除本会话创建的临时文件。
