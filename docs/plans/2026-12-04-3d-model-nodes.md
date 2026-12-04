# 3D 模型与 3D 组件拆分节点（方案 v2）

> 状态：草案 v2（按用户 2026-12-04 反馈重做交互：多视图、去背景、自动压缩、API 统一托管到 tranapi）。待 S0 实测与 R3D-c 调研结论回填 §7 后送计划评审。
> 证据：`.reports/R3D-a.md`、`.reports/R3D-a2.md`（上游协议）、`.reports/R3D-b.md`（代码地图）、`worktrees/Lumina-E/S0/.reports/S0.md`（实测，进行中）、`.reports/R3D-c.md`（去背景与多视图，进行中）。

## 1. 用户与场景

员工主要在 Lumina 里先生图（角色、道具、产品），再把图变成 3D。图通常带背景、尺寸大、只有正面。所以 3D 节点的核心不是「填参数」，而是**把画布上已有的图快速、正确地喂进去**：选哪张当正视图、补哪些视角、去掉背景、尺寸合规，然后少量关键参数，再生成。

主旅程：
1. 图片节点工具条「以此图继续生成」→ 新增「生成 3D 模型」，自动建 3D 节点并把这张图放进正视图。
2. 在 3D 节点视图条里补后/左/右等视角（从画布选图或本地上传，都会在画布上生成可见的图片节点并连线）。
3. 一键「去除背景」：为每个视角产出新的透明底图片节点并自动接替原连线（原图保留）。
4. 调任务类型、面数、纹理与格式 → 生成 → 右侧出现 3D 结果节点（预览图）→ 双击旋转查看、下载、接出组件拆分。

## 2. 调研结论（决定方案的事实）

| 事实 | 来源 |
|---|---|
| 3.6 只在 TokenHub：`/v1/api/3d/submit|query`，Bearer，`hy-3d-3.6`，文生/单图/多视图，并发 3 | 腾讯云 1823/141364、1823/130051 |
| prompt 与图片互斥；多视图视角 back/left/right/left_front/right_front/top/bottom，正视图走 `image_url`；`generate_type` Normal/Geometry；`face_count` 1000–2000000；`face_strict_mode`；`style`（仅文本）；`enable_pbr`/`seam_less`/`tex_res`/`tex_fmt`/`bake_lighting`（仅 Normal）；`ao_strength`（仅多视图+Normal）；`result_format` stl/usdz/fbx | 1823/141364 |
| 单边 128–5000；base64 ≤6MB，URL <10MB；多视图仅 jpg/png | 同上 |
| 组件拆分 `hy-3d-component` 只收 FBX 公网 URL，输出每部件一个 glb，并发 1 | 1823/137176 |
| 唯一可用的异步链路是生图；GLB 不能走图片下载管线；项目保存 GC 只认图片字段 | R3D-b §0、`project_state.rs:158` |

## 3. 单向门

1. **3D 与去背景 API 统一托管在 tranapi（服务端中转），不像生图那样把上游 Key 下发给客户端。** 理由：上游 Key 不离开服务器；拆分要用源任务的上游结果 URL（24h 有效），由服务端持有并编排（必要时先转 FBX）最简单；同一 Key 被全企业共用、上游并发只有 3/1，需要服务端排队；用量天然在服务端记账。否决：沿用「路由下发 + Rust 直连」（客户端无法提供公网 URL，拆分 24h 后不可用，多员工并发无排队）。记入 ADR 0004。
2. **客户端只认 tranapi 的公开任务 id**：`ai_generation_jobs` 加 `job_kind`（`image` | `model3d` | `model3d_split`）列自愈，上游 id/URL 不进客户端 SQLite。结果文件由 Rust 下载（tranapi 返回的下载地址只在 Rust 内存）落 `projects/<id>/outputs/models/`，白标命名。
3. **新依赖只加 `three`**（GLTFLoader + OrbitControls）。画布上只显示静态预览图，查看器弹窗是唯一 WebGL 上下文（Chromium 每页约 16 个上限）。若 S0 证实 glb 用 Draco/meshopt，解码器本地打包。
4. **新数据类型 `model3d`**，视角绑定存在连线数据 `CanvasEdgeData.view3d`（断线即解绑，不在节点里藏图片）。
5. **去背景是通用图片能力**：任何图片节点可用，产出新的透明底图片节点（非覆盖）；3D 节点只是批量调用它。服务方用 TokenHub 多媒体工具 `image-cutout`（同一 Bearer Key，收 data URI base64，异步，输出透明底 PNG，约 0.01–0.16 元/张；1823/141384）。否决：数据万象 CI（要 COS 桶与签名）、本地/自托管开源模型（可商用的 BiRefNet/rembg 体积 170MB–1GB，CPU 慢）。
6. **多视图走 base64，不做图片托管**：实测 `multi_view_images[{view_type, view_image_base64}]`（文档未列此字段）与正视图 `image_base64` 被接受，结果几何与单图基线有系统差异（S0 §10）。文档字段是 URL 形态，同样可用。因字段未写进文档，G3 验收加一次非对称物体对照（约 45 积分）证明各视角确实被使用；若证伪再改为 tranapi 临时托管 + URL。

## 4. 交互设计

### 4.1 「3D 模型」节点 `model3dGen`（宽约 560px）

```
┌──────────────────────────────────────────────────────────────┐
│ 视图                                         [去除背景]       │
│ ┌────┐ ┌────┐ ┌────┐ ┌────┐ ┌────┐ ┌────┐ ┌────┐ ┌────┐      │
│ │ 图 │ │ 👤 │ │ 👤 │ │ 👤 │ │ 👤 │ │ 👤 │ │ 👤 │ │ 👤 │      │
│ │正视│ │后视│ │左视│ │右视│ │左前│ │右前│ │顶视│ │底视│      │
│ └────┘ └────┘ └────┘ └────┘ └────┘ └────┘ └────┘ └────┘      │
│ （未放图片时显示提示词框 + 风格）                              │
│ 任务类型                              [几何纹理 | 白模]       │
│ 目标面数  ━━━━━━━━━●  [ 500000 ]      严格面数 ⓘ  ○           │
│ PBR 贴图  ○                           纹理分辨率 [2K|4K|8K]   │
│ 减少接缝 ⓘ ○                          保留原图光照 ⓘ ○        │
│ 环境光遮蔽 ⓘ ━●━━━━━━━  [ 0.00 ]       （仅多视图）           │
│ 贴图格式  [PNG ▾]                     模型格式 [GLB ▾]        │
├──────────────────────────────────────────────────────────────┤
│ [模型 ▾] [1 个 ▾]                                  [✦ 生成]   │
└──────────────────────────────────────────────────────────────┘
```

- **生成方式不做下拉，由输入推导**：无图 → 文生 3D（显示提示词框与风格）；只有正视图 → 单图；正视图 + 任一其他视角 → 多视图。视图条本身说明状态，不加模式标签。参考图的「+」上传槽与「生成方式」下拉都去掉。
- **视图条**：8 个 56px 方格，空格是线性图标 + 视角名，填充后显示缩略图（透明底用棋盘格底，去没去背景一眼可见）。正视图在放了其他视角时为必填，缺失则该格描红并禁止生成。
  - 连线进节点左侧唯一的图片端口，自动填入第一个空视角（正视图优先）；方格之间拖拽可互换视角。
  - 点空格：「从画布选择」（复用 `ReferencePicker`）/「本地上传」（在节点左侧生成上传节点并连线）。画布是图片唯一来源，节点里不藏图。
  - 悬停已填格：去除背景、定位来源、移除（断线）。
- **去除背景**：右上按钮批量处理所有未透明的视角；单格也可单独处理。实测上游不会自动去背景（背景会变成模型碎片），所以不透明的视角格右下角显示一个警告色小点（Tooltip 说明），点生成时若仍有不透明视角，弹一次确认「仍然生成 / 先去除背景」。每张产出新透明底图片节点，放在源图旁，连线改接新节点并保留视角；原图与原连线历史可撤销。
- **自动压缩：不做开关，始终开启。** 提交时 Rust 按上游限制自动缩放与重编码（单边 ≤5000、体积达标、多视图转 png），用户无需理解限制；单边 <128 的图在方格上直接标错。
- **参数**：两列网格，按条件显隐而不是灰掉——白模隐藏全部纹理项；环境光遮蔽只在多视图出现；风格只在文生 3D 出现。只有术语项（严格面数、减少接缝、保留原图光照、环境光遮蔽）带 ⓘ Tooltip，其余不加说明文字。数值用等宽字体。范围、选项与默认值来自 tranapi 下发的模型 `options`。
- **节点可折叠参数区**（标题行折叠按钮，状态存节点数据），折叠后只剩视图条 + 一行参数摘要，方便大画布排布。
- **底部**沿用 `NODE_CONTROL_FOOTER_CLASS`：模型、数量（1–3，每个数量一个独立任务与结果节点）、生成。不显示积分。
- **生成中显示在产物节点上，与生图一致**（`ImageNode.tsx:262`）：点生成后立即在右侧按数量创建「3D 结果」占位节点并连线，进度遮罩 `NodeProgressOverlay`、失败态 `resolveNodeStatusSurfaceClass` 与重试/错误报告（`ImageGenerationFailureActions`）都在结果节点上；生成节点只在提交瞬间显示「提交中」，随后恢复可编辑、可再次生成。生成节点自身只承载输入校验错误（`NodeInlineError`）。组件拆分同理。

### 4.2 「3D 结果」节点 `model3dResult`

- 显示上游预览图；拆分结果右上角显示部件数。双击打开查看器。
- 工具条：查看、下载、组件拆分（建拆分节点并连线）、加入对话。
- **下载交互**（沿用图片节点的下载结构 `NodeActionToolbar.tsx`：无预设目录时直接弹系统另存为，有预设目录时弹菜单「另存为 + 预设目录列表」）：
  - 普通结果：菜单顶部加一行格式分段，只列本次实际拿到的格式（不选附加格式时为 GLB / OBJ，选了则为 GLB / FBX 等），默认选中生成时选的模型格式；只有一种格式且无预设目录时，点下载直接另存为。OBJ 以 zip 交付（含 mtl 与贴图）。
  - 拆分结果：下载内容为「全部部件」zip（`model-<id>-parts.zip`，内含 `part-1.glb`…）；单个部件在查看器部件列表每行的下载图标里下载。
  - 查看器右上同样有下载按钮，弹同一个菜单。
  - 文件名白标：`model-<id>.<ext>`；下载是本地文件复制，不再请求网络。
- 查看器 `Model3DViewerModal`：沿用 `ImageViewerModal` 外壳与动效；旋转/缩放/平移、重置视角、线框/白模切换；拆分结果左侧部件列表，点选高亮、可隐藏。

### 4.3 「3D 组件拆分」节点 `model3dSplit`

- 输入一个 `model3d`；**不重复显示模型预览图**（来源由连线表达），本体只有一行 `[标题] [模型 ▾] …… [拆分]`，宽约 280px；源已过期等错误用 `NodeInlineError`。
- 产出一个带 `parts[]` 的 `model3dResult`，不按部件拆成多个节点。
- 可拆分范围由 tranapi 决定：源任务的上游结果仍有效（约 24h）时直接拆；过期返回封闭错误码 `source_expired`，节点提示重新生成。

### 4.4 入口

- 新建菜单与连线推荐菜单：「3D 模型」「3D 组件拆分」（新图标键 `cube`）。
- 图片节点「以此图继续生成」菜单增加「生成 3D 模型」；图片节点工具条增加「去除背景」。

### 4.5 白标

- 模型显示名由管理员设为白标名，客户端不得出现「混元」「腾讯」「TokenHub」。白标扫描规则加 `tencentmaas`、`tokenhub`、`hy-3d`、`hunyuan`。
- 文件名 `model-<shortid>.glb`、`model-<shortid>-part-<n>.glb`；下载/导出不含上游名。

## 5. 模块与接口

### 5.1 tranapi（跨仓；按其 DISPATCH 派工；部署先问用户）

- capability 增 `model3d`、`model3d_split`、`image_matting`（去背景）；服务端适配器（名称不含供应商字样）调用 TokenHub。
- 客户端接口（草案，契约最终以 `../tranapi/docs/contract.md` 为准）：
  - `POST /api/v1/client/model3d/jobs`：`{ public_model_id, prompt?, style?, views?: { front, back, left, right, left_front, right_front, top, bottom }（每项为客户端已压缩的 base64 或 asset_id，取决于 S0）, params: { generate_type: "textured"|"geometry", face_count, face_strict, pbr, tex_res, tex_format, seamless, keep_lighting, ao_strength, model_format } }` → `{ job_id, status }`
  - `POST /api/v1/client/model3d/split-jobs`：`{ public_model_id, source_job_id }` → `{ job_id, status }`
  - `GET /api/v1/client/model3d/jobs/:id` → `{ status: queued|running|succeeded|failed, error_code?, files?: [{ role: "model"|"preview"|"part", format, index?, download_url }] }`
  - `POST /api/v1/client/images/matting`：图片 → 透明底 PNG（同步或任务，取决于服务方）
- 服务端：任务表、按上游 Key 的并发排队、源结果 URL 保留到过期、拆分前按需转 FBX、用量记账、错误码封闭化。

### 5.2 Rust

- `commands/model3d.rs`：`submit_model3d_job` / `submit_model3d_split_job` / `get_model3d_job` / `cancel_model3d_job` / `remove_image_background`；图片预处理（压缩、格式）；下载落盘（沿用生图的重定向策略与「写前复核任务仍 running、epoch 未变」）；`job_kind` 自愈列；`collect_image_paths_from_nodes` 加 `modelUrl`、`extraFiles[].url`、`parts[].url`。
- 不新增上游 adapter，走现有 tranapi 客户端（access token、刷新与错误码化）。

### 5.3 前端

- 域：`CanvasDataType` 加 `model3d`；`CanvasEdgeData.view3d`；三种节点类型与数据接口；`nodeRegistry.ts` 定义（`agent.creatable=false`，只读字段）；`nodes/index.ts`；`nodeDisplay.ts`。
- 目录：`managedCatalogStore` 映射 3D 与去背景模型。
- 应用层：`model3dGenerationRun.ts`、`model3dViewBinding.ts`（视角分配/互换/改接）、`imageMattingRun.ts`；续查复用 `generationJobRecovery`。
- UI：`Model3DGenNode.tsx`、`Model3DViewStrip.tsx`、`Model3DParamsGrid.tsx`、`Model3DResultNode.tsx`、`Model3DSplitNode.tsx`、`Model3DViewerModal.tsx`；滑杆与开关若 `primitives.tsx` 无对应原语，新增 `UiSlider`、`UiSwitch` 到 primitives（其余地方不另造）；i18n zh/en 同步。

## 6. 延伸功能（不在本期，排期另定）

1. **一键补全多视图**：用生图模型从正视图生成后/左/右视图，自动填入视图条（Lumina 独有优势，多视图质量提升明显）。
2. **截图到画布**：查看器里把当前角度截成图片节点，回到 2D 生图链路。
3. Hy3D 其他能力：智能拓扑/减面、纹理重绘、UV 展开、绑骨与动作、格式转换（待 R3D-c 给出输入输出与积分）。
4. 导入本地 3D 文件（上传到 tranapi 临时托管后可拆分）。

## 7. 实测结论（S0，`card/S0-3d-spike` `e8f398c`，报告 `worktrees/Lumina-E/S0/.reports/S0.md`）

| 结论 | 对实现的要求 |
|---|---|
| 参数错误返回 **HTTP 200** + `{id:"", status:"failed", error}`；只有鉴权/额度/网关错误是非 2xx（402 `401008` 免费额度耗尽） | tranapi 以 `id` + `status` 判成功，错误码封闭化 |
| `result_format` 大小写敏感，须 `FBX`/`STL`/`USDZ`（文档写小写会被拒）；设 FBX 时仍返回 glb + 独立 fbx，共用一张预览 | 模型格式选 FBX 不影响预览与查看 |
| 文档说会拒的 `ao_strength`+单图被接受并计费；`generate_type=LowPoly` 任务**永久 queued** | tranapi 必须自己校验枚举与组合规则，不能靠上游兜底 |
| 并发满返回 200 + `RequestLimitExceeded.JobNumExceed`，无 429 | tranapi 按 Key 排队，客户端看到「排队中」 |
| glb 无 Draco/BasisU/meshopt，贴图内嵌 JPEG；`face_count` 被精确遵守；20 万面带纹理 glb 约 7MB | 查看器只需 `GLTFLoader`；后台默认面数建议 50 万（200 万面文件过大） |
| 3.6 的 FBX 预签名 URL 原样喂组件拆分**直接接受**，63s 出 7 个部件 glb（合计 15.9MB），**部件没有预览图** | 拆分不需要格式转换（源任务无 FBX 时才用 `hy-3d-format`）；拆分结果预览由查看器首次打开时渲染 |
| **上游不去背景**：带背景图生成后背景变成悬空几何碎片 | 「去除背景」是必要步骤：有不透明背景的视角在视图格上给出提示，并在生成前提醒（见 §4.1） |
| 结果 URL 为 COS 预签名、24h，下载不需鉴权；重复查询幂等 | Rust 直接下载 |
| 免费额度按模型独立；用户已开 3.6 后付费 | 实测累计 255 积分 |
| 多视图：全 base64（`view_image_base64`，文档未列）与全 URL 都被接受，104s 完成；多视图预览 1024²、单图 2048² | 直接 base64，不建图片托管；UI 不写死预览尺寸 |

## 8. 卡片与依赖

| 卡 | 内容 | 依赖 | 验证 |
|---|---|---|---|
| S0 | 上游实测 | — | 报告附原始响应（Key 打码） |
| G3 | tranapi：3D/拆分/去背景中转、排队、记账、契约文档、后台模型配置 | S0、R3D-c | 协议测试 + 评审；部署先问 |
| L3-1 | Rust 命令、预处理、下载落盘、job_kind、GC；对 tranapi mock 的测试（tracer bullet） | G3 契约定稿 | Carbon 评审 + Sol 探针 |
| L3-2 | 3D 模型节点：视图条、参数网格、生成与结果节点、入口 | L3-1 接口（可对 mock 并行） | 评审 + 截图 |
| L3-3 | `three` 查看器弹窗 | S0（glb 扩展） | 截图 + 大文件加载 |
| L3-4 | 去背景（图片工具条 + 3D 视图条批量）| L3-1、L3-2 | 评审 + 截图 |
| L3-5 | 组件拆分节点 + 部件查看/下载 | L3-1~3 | Carbon 评审 + deepseek 探针 |

分工（用户决定）：后端（G3、L3-1、L3-5 后端部分）由 `codex gpt-6.2-sol` 写；前端（L3-2~5 界面）由 `agy gemini-4-neon` 写；`pi deepseek-flash` 做独立测试、探针、构建与其余杂项。评审用 Carbon；后端敏感区的独立探针由 deepseek 担任（与 Sol 异族），表中「Sol 探针」均改为 deepseek 探针。
