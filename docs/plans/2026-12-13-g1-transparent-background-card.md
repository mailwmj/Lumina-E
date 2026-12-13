# G-1 透明底出图与抠图（客户端侧，GPT + Gemini 双通道）

> 跨仓卡。控制面侧（契约字段、后台校验、文档）在 `../tranapi` 的 `docs/plans/g1-transparent-background-card.md`，由 `tranapi` 自己的卡完成；本文件只派客户端侧工作。
> 契约：`image.options.supports_transparent_background`（可选布尔，缺省 `false`）与 `request_profile.background`（`"omit"`/缺省不发 | 字符串值）。tranapi 侧尚未合入；客户端以本卡 [关键语义] 为准，未知键按缺省处理，可先于 tranapi 合入。
> 不在本卡范围：蒙版编辑（`referenceType: MASK`）、拆图层多输出、`task: UPSCALE`（分别留给 G-2 / G-3 / G-4）。

---

## G-1c 客户端：透明背景开关、双通道线协议与 alpha 管线

**[角色]** 你是 Lumina-E 客户端实现者：把控制面的模型能力变成节点开关，按适配器写对应字段（OpenAI 顶层 `background`、Gemini `imageConfig.background`，Gemini 带参考图时补 `imageMetadata.referenceType`），并保证返回图 alpha 不丢。

**[边界]** 只在本卡 worktree 内工作。不加依赖；不改编排/Agent 转发；不改 `openai_image*` 的其它出图字段语义；不做蒙版、拆层、放大；不改 `request_profile` 既有键的行为。

**[背景]** 先读（以 `git show origin/main:<path>` 为准）：本仓 `AGENTS.md`、`docs/agents/decisions.md`、`docs/agents/domain.md`；`../tranapi` 的 `docs/model-profiles.md` §1（`request_profile` 现有键）。代码：`src-tauri/src/managed/types.rs`（`PublicImageModelOptions`，237 行）、`src-tauri/src/commands/ai.rs`（`ImageJobInput` 67 行、`submit_generate_image_job_with_env` 839 行）、`src-tauri/src/ai/mod.rs`（`ManagedImageRequest` 12 行）、`src-tauri/src/ai/providers/openai.rs`（`ImageRequestProfile` 约 145 行、`build_profile_generation_body` 约 400 行、`build_profile_edit_text_fields` 约 428 行、`submit_managed_openai_image`）、`src-tauri/src/ai/providers/gemini.rs`（`build_request_body` 53 行）、`src-tauri/src/commands/image.rs`（`strip_image_metadata` 528 行、`download_and_prepare_generated_image` 800 行）、`src/commands/managed.ts`、`src/commands/ai.ts`、`src/features/managed/managedModelMapping.ts`、`src/features/canvas/models/types.ts`、`src/features/canvas/models/availableModels.ts`、`src/features/canvas/infrastructure/tauriAiGateway.ts`、`src/features/canvas/nodes/ImageEditNode.tsx`、`src/features/canvas/ui/ModelParamsControls.tsx`、`src/features/canvas/domain/nodeRegistry.ts`、`src-tauri/src/commands/image_display_tiers.rs`。

上游已实测（2026-12-13，不用重测）：
- OpenAI 兼容通道：顶层 `"background": "transparent"`（大小写均可）。`gpt-image-2`、`gpt-image-2.5`、`gpt-image-2.5-flare`、`gpt-image-2.5-sunburst`、`gpt-image-2.6`、`gpt-image-2.6-flare`、`gpt-image-2.6-sunburst` 全部返回 RGBA PNG（视觉为干净抠图，全透明像素 40%–49%）；高品质通道的 `gpt-image-2.6-flare`/`-sunburst` 同样返回 RGBA PNG。`output_format: "png"` 一起发更稳，但不发 `background` 单独也出 PNG。计费不变。
- Gemini 原生通道：`generationConfig.imageConfig.background: "TRANSPARENT"` 时 `gemini-nano-banana-3` 返回 RGBA PNG（73% 全透明）；参考图 part 加同级 `"imageMetadata": {"referenceType": "BASE_IMAGE"}` 时抠图成立。`gemini-3.1-flash-image-preview` 接受参数但返回 JPEG（无 alpha），所以开关显隐只能由模型能力字段决定，不能按 `adapter_type` 判断。

**[目标]** 模型声明支持透明背景时，图片生成/编辑节点的参数面板出现「透明背景」开关；开启后按适配器写对应字段，关闭时请求体与改动前逐字节一致；返回图从落盘到画布预览全程保留 alpha。

**[关键语义]**（实现必须满足，别处描述与此冲突时以此为准）
- 新字段**只在** `request.transparent_background == true` **且** `profile.background` 非 `Omit` 时写出。profile 是按路由固定的配置，不能单凭它写字段，否则配了 `background` 的模型每次出图都变透明。
- `transparent_background == true` 时以下情况一律 `non_retryable InvalidInput`、上游调用 0 次：`profile.background` 为 `Omit`/缺省；`profile.output_format` 为 `jpeg`/`jpg`（大小写不敏感）；路由适配器为 `openai_chat`。
- `imageMetadata.referenceType: "BASE_IMAGE"` 只对单张参考图实测过；按卡写入每个参考图 part，并在报告中注明多图行为未经上游验证。
- 不复用 `extra_params` 传递该字段（该通道两个适配器都不读）。

**[范围]**（估算 ≤320 行，含测试另计）
- 能力下发：`src-tauri/src/managed/types.rs` 的 `PublicImageModelOptions` 与 `src/commands/managed.ts` 同名接口加 `supports_transparent_background: bool`（Rust `#[serde(default)]`，线上键名 snake_case，缺省 `false`）；`src/features/canvas/models/types.ts` 的 `ImageModelDefinition` 加 `supportsTransparentBackground: boolean`，由 `managedModelMapping.ts` 填充（缺省 `false`）。
- 请求透传：`ImageJobInput` 与 `ManagedImageRequest` 加 `transparent_background: bool`（`#[serde(default)]`），`submit_generate_image_job_with_env`（`commands/ai.rs` 839 行）原样带入；`src/commands/ai.ts`、`tauriAiGateway.ts` 与 `ImageEditNode` 提交点补该字段（模型能力 ∧ 节点开关）。Agent 的 `generateImageTool` 不改，恒为 `false`。
- 请求档（`openai.rs`）：`ImageRequestProfileWire`/`ImageRequestProfile` 加 `background: ResponseFormatMode`（默认 `Omit`，解析与 `output_format` 相同）；`build_profile_generation_body` 与 `build_profile_edit_text_fields` 增加 `transparent_background: bool` 参数，按 [关键语义] 写顶层 `background`（JSON 与 multipart 两条路径）。
- Gemini（`gemini.rs`）：`build_request_body` 增加 `&ImageRequestProfile` 与开关参数，按 [关键语义] 写 `generationConfig.imageConfig.background`，并给每个参考图 part 追加与 `inlineData` 同级的 `"imageMetadata": {"referenceType": "BASE_IMAGE"}`。`responseModalities` 保持 `["TEXT","IMAGE"]`。
- 节点数据：在 `src/features/canvas/domain/nodeRegistry.ts` 的 `imageEdit` 定义里给 `createDefaultData` 加 `transparentBackground: false`，并补 `ImageEditNodeData` 类型；Agent `readableFields`/`writableFields` **不加**该字段。`StoryboardGenNode` **不在范围**（`split_image` 切格固定编码 JPEG，透明会丢）。
- UI（复用 `src/features/canvas/ui/ModelParamsControls.tsx` 现有面板与选项样式，不新建组件）：
  - 参数面板最后一行（张数之后）加「透明背景」开关，仅在 `selectedModel.supportsTransparentBackground` 为真时渲染（不支持时整行不渲染，不置灰），默认关闭，不加说明文字。
  - 开启时参数按钮摘要追加 `· 透明`（如 `16:9 · 2K · 透明`）。
  - 切换模型：新模型不支持则复位为关闭；切回支持的模型保持关闭。
  - 不写入 `updateLastImageGenerationOptions`，新节点总是默认关闭。
  - 文案走 i18n（中英两份键）。
- 图片管线：`encode_image_display_tiers`（`src-tauri/src/commands/image_display_tiers.rs:128`）已在 `has_alpha()` 时编码 PNG，`strip_png_metadata` 保留 `tRNS`；本项以回归测试为主，测试暴露问题才改，且只改「生成结果」链路。节点预览与图片查看器对含 alpha 的生成结果复用 `src/index.css` 的 `.checkerboard-surface`（参照 `Model3DViewStrip.tsx:225` 的用法），透明区不得显示为纯黑或纯白。
- 文档：`docs/agents/tracker.md` 记录契约新增；`docs/agents/domain.md` 若有模型能力词条则同步一行。

**[步骤]**
0. **先交技术方案，不写代码**：写 `.reports/G1c-plan.md`（≤150 行）：每个改动点的函数签名变更、所有调用点清单（`grep` 结果）、新增测试名与断言要点、UI 开关在 `ModelParamsControls` 的接入方式（props 增减）、预览/查看器的棋盘格接入位置、识别出的风险与卡片未覆盖之处。写完即结束本轮回复，首词 `PLAN-READY`，等 Lead 评审通过后再实现。
1. 先写 Rust 失败测试（两个适配器的请求体形状、一致性校验）。
2. 改 `ImageRequestProfile`、OpenAI 生成/编辑两条路径、Gemini 请求体。
3. 透传字段与提交点接线。
4. 节点数据、前端映射与开关、切模型复位。
5. 管线 alpha 测试与棋盘格渲染。
6. 自检：`npm run verify`、`cd src-tauri && cargo test`；`npx vite build && npm run check:white-label -- dist`；界面改动截图（可用组件测试渲染 + vitest 快照/DOM 断言替代真实窗口截图，不运行 `npm run dev`）。

**[验收]**（每条写成测试或截图证据，报告给测试名）
1. OpenAI 生成（JSON）：profile `background = "transparent"` 且开关真 → mock 上游体顶层含 `"background": "transparent"`；开关假（profile 配了 `background`）→ 与改动前深相等；profile `omit` 且开关假 → 与改动前深相等。
2. OpenAI 编辑（multipart）：开关真 → 表单含 `background=transparent`；参考图 0/1/2 张时 `image`/`image[]` 字段与改动前一致；开关假 → 表单字段集合与改动前完全一致。
3. Gemini：profile `background = "TRANSPARENT"` 且开关真 → `generationConfig.imageConfig.background == "TRANSPARENT"`；开关假（profile 配了）→ 整个请求体与改动前深相等（无 `background`、无 `imageMetadata`）。
4. 抠图：Gemini 带 2 张参考图且开关真 → 两个 part 都有 `imageMetadata.referenceType == "BASE_IMAGE"`，`inlineData.data` 仍是裸 base64（无 `data:` 前缀）。
5. 一致性：开关真且（a）profile 未配 `background`、（b）`output_format = "JPEG"`、（c）适配器 `openai_chat`，三种情况各一条用例 → 任务 `invalid_input`，mock 上游调用 0 次。
6. 矩阵：按 `docs/agents/lesson.md` 第 1 条，开关假时 适配器(openai_image / openai_image_async / gemini_image) × 参考图(0/1/2) 全部与改动前请求体逐字段相等（用改动前的构造结果做基线）。
7. 能力门控（组件测试）：无 `supports_transparent_background` 的模型映射为 `false` 且面板不渲染该行；有则为 `true` 且渲染；开启后摘要含「透明」；从支持切到不支持 → 节点数据 `transparentBackground === false` 且提交值为 `false`；切回支持仍为关闭；新建节点默认关闭（不受上次选择影响）。
8. alpha 落盘：合成 RGBA PNG（含 50% alpha 区域）走「下载 → strip → display tiers」，落盘与档位文件均为 PNG，透明区 alpha 值不变。
9. 渲染：含 alpha 的生成结果在节点预览与查看器的容器带 `.checkerboard-surface`（DOM 断言 + 截图或渲染快照）；不含 alpha 的结果不带。
10. 白标：`npm run check:white-label -- dist` 0 命中；新增测试样例用 `test-key-SENTINEL-<随机>` / `upstream.invalid`；`npm run verify` 与 `cargo test` 全绿。

**[代码形态]** 不写冗余的内部空值/类型防御、不吞错误、不加兜底分支；只在系统边界（反序列化、上游响应）校验。主代码不写仅测试用的代码。超过估算 1.5 倍先简化再交付。

**[停止条件]** 同一验收项 3 种方法都失败即停并报告；不改验收、不跳检查、不用 sleep/重试凑通过；不为通过测试改动 `strip_*` 的其它格式行为。范围外既有检查失败：提交已完成工作后以 NEEDS-INPUT 停止。

**[交付]** 分支 `card/G1-transparent-background`，Conventional Commits，不加 `Co-Authored-By`。证据写 `.reports/G1c.md`（改动文件:行、测试名、请求体前后对比、截图路径）。最后回复首词 DONE / PARTIAL / NEEDS-INPUT / STUCK，结论 + 提交哈希 + 每条验收一行 + 遗留项，≤1200 字。

**[上线顺序]**（Lead 执行）
1. `tranapi` 侧合入并部署。
2. 生产为已实测出 alpha 的模型同时补 `options.supports_transparent_background: true` 与 `request_profile.background`（GPT 通道 `"transparent"`；Gemini 通道 `"TRANSPARENT"`）：`39`、`40`（$0.01 通道）、`41`、`42`（高品质通道）、`43`（Gemini 通道）。`preview-config` 确认下发。
3. 客户端发版；未发版前该字段对客户端是未知键，按缺省 `false` 处理，不影响现有出图。
4. 禁止置 `true`：`gemini-3.1-flash-image-preview`（JPEG）、`gemini-3-pro-image-preview` / `gemini-nano-banana-2.1`（未验证）、zntcode（provider 5）下的模型（通道未验证）。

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
