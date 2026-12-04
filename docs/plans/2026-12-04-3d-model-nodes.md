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
2. **客户端只认 tranapi 的公开任务 id**：`ai_generation_jobs` 加 `job_kind`（`image` | `relay`）列自愈，上游 id/URL 不进客户端 SQLite。结果文件由 Rust 下载（tranapi 返回的下载地址只在 Rust 内存）落 `projects/<id>/outputs/models/`，白标命名。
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
  - 点空格：「从画布选择」（弹出当前画布所有带图节点的缩略图网格，点选即连线到该视角；现有 `ReferencePicker` 是提示词 @ 引用弹层且未被使用，不复用）/「本地上传」（在节点左侧生成上传节点并连线）。画布是图片唯一来源，节点里不藏图。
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

### 5.1 tranapi 中转契约（单向门；定稿后写入 `../tranapi/docs/contract.md` §1.7 与 `model-profiles.md`）

**目录下发**
- `models.capability` 增 `model3d`、`model3d_split`、`image_matting`。迁移 `0003` 重建 `models` 与 `usage_events` 两表以放宽 CHECK（`usage_events.capability` 增三值，`action` 增 `model3d_generate`/`model3d_split`/`image_matting`），数据原样保留；客户端用量上报接口 `POST /usage/report` 的 zod 枚举**不变**（中转用量只由服务端写入）。
- `RuntimeModelEntry.route` 改为可选（`runtimeConfig.ts:26-38`）；`adminSchemas.ts` 的 options 改为按 capability 区分的 schema（image 保持现有 4 字段严格对象），两处 `z.enum(['image','text'])` 扩展。
- `providers.adapter_type` 增 `tokenhub_relay`（服务端专用，不下发）。`auth_type=bearer`。
- `GET /runtime-config?adapters=...`：只有当 `adapters` 含 `relay` 时才下发中转模型（旧客户端不传 `relay`，不受影响）。中转模型条目**没有 `route`**，改为 `"delivery": "relay"`；其余字段同现有（`public_model_id`、`display_name`、`capability`、`sort_order`、`options`）。
- `options`（管理员填写，服务端 zod 校验）：
  - `model3d`：`{ "inputs": ["text","image","multiview"], "generate_types": ["textured","geometry"], "face_count": {"min":1000,"max":2000000,"default":500000}, "styles": ["qinghuaci","china_style","sculpture","cartoon","cyberpunk"], "tex_resolutions": ["2k","4k","8k"], "tex_formats": ["png","jpeg","webp"], "model_formats": ["glb","fbx","stl","usdz"], "max_outputs": 3 }`
  - `model3d_split`、`image_matting`：`{}`
- `request_profile`（服务端自用）：`{ "max_concurrency": 3 }`（拆分 1；抠图 `{ "version": "1.0-flash", "max_concurrency": 10 }`）。

**任务接口**（Bearer access token；鉴权、停用、过期规则同现有客户端接口）
- `POST /api/v1/client/relay-jobs`，body ≤ 48MB：应用层现有 `/api/v1/client/*` 64KB 上限（`src/app.ts:12`、`:85-93`）对此路由单独放宽到 48MB，其余路由不变；nginx 同步放宽该 location（部署卡）：
  ```json
  { "client_request_id": "<uuid v4>", "public_model_id": "studio-3d", "task": "model3d_generate",
    "input": { "prompt": "…", "style": "cartoon",
               "views": { "front": {"mime":"image/png","data":"<base64>"}, "back": {…}, "left": {…}, "right": {…},
                          "left_front": {…}, "right_front": {…}, "top": {…}, "bottom": {…} } },
    "params": { "generate_type": "textured", "face_count": 500000, "face_strict": false, "pbr": false,
                "tex_resolution": "4k", "tex_format": "png", "seamless": false, "keep_lighting": false,
                "ao_strength": 0, "model_format": "glb" } }
  ```
  - `task=model3d_split`：`input: { "source_job_id": "<relay job id>" }`，无 `params`。
  - `task=image_matting`：`input: { "image": {"mime","data"} }`，无 `params`。
  - 校验（服务端是唯一闸门，上游不可信，见 §7）：`task` 与模型 capability 一致；`prompt` 与 `views` 二选一；`style` 只配 `prompt`；有 `views` 则必须有 `front`；`views` 除 `front` 外有任意一个即为多视图，此时 `options.inputs` 须含 `multiview`；`ao_strength` 只在多视图且 `textured` 时允许非 0；`geometry` 时纹理参数（pbr/tex_*/seamless/keep_lighting/ao_strength）必须为默认值；所有枚举必须在该模型 `options` 内；`face_count` 在范围内；图片 mime 为 png/jpeg（正视图另可 webp），解码后 ≤ 6MB；`client_request_id` 对同一用户幂等（重复提交返回原任务，不再计费）。不合规返回 `400 invalid_input`（附 `field`）。
  - 映射：`textured→Normal`、`geometry→Geometry`；`model_format=glb` 不传 `result_format`，其余转大写；`tex_resolution` 原样小写；`views.front→image_base64`，其余视角 → `multi_view_images[{view_type, view_image_base64}]`。
  - 响应 `202 { "job_id", "status": "queued" }`。
- `GET /api/v1/client/relay-jobs/:id`（只能查自己的任务，否则 404）→
  `{ "job_id", "task", "status": "queued"|"running"|"succeeded"|"failed"|"cancelled", "error_code"?, "files"?: [{ "role": "model"|"preview"|"part"|"image", "format": "glb"|"obj_zip"|"fbx"|"stl"|"usdz"|"png", "index"?, "download_url", "expires_at" }] }`；`download_url` 为上游预签名地址（只进 Rust 内存）。
- `POST /api/v1/client/relay-jobs/:id/cancel` → 排队中的任务直接取消；已提交上游的标记 `cancelled`，不再对客户端返回结果（上游无取消接口，照常计费）。
- 封闭错误码：`invalid_input`、`input_too_large`、`source_expired`、`source_not_found`、`quota_exhausted`（上游 402 等额度问题，提示联系管理员）、`upstream_rejected`（200+`status:failed`+error）、`upstream_failed`（任务 failed）、`upstream_unavailable`（网络/5xx，可重试）、`model_unavailable`、`job_not_found`。上游原始 code/message 只进服务端日志的脱敏字段，不返回客户端。

**服务端行为**
- 表 `relay_jobs`：`id`(uuid)、`enterprise_id`、`user_id`、`model_id`、`key_id`、`task`、`status`、`client_request_id`、`upstream_job_id`、`source_job_id`、`intermediate_upstream_job_id`（转 FBX 用）、`error_code`、`created_at`、`submitted_at`、`finished_at`。**不存图片、不存上游 URL、不存上游响应体**；提交请求体只在内存中保留到提交成功。
- 排队：按 `key_id` 计并发（`request_profile.max_concurrency`），超出时 `queued`；上游返回 `JobNumExceed` 时视为未提交、留在队列。单进程内的定时器推进队列与状态（轮询上游间隔 ≥5s，查询结果在内存缓存 5s，客户端频繁轮询不放大上游请求）。服务重启时，`queued` 且请求体已丢失的任务置 `failed`/`upstream_unavailable`。
- 拆分：源任务须属于同一用户、`succeeded`、完成不超过 23h，否则 `source_expired`；重新查询源上游任务取 `fbx` URL；没有 fbx 时先提交 `hy-3d-format`（`format: "FBX"`）作为中间任务，完成后再提交组件拆分。
- 用量：中转任务终态时由服务端直接写 `usage_events`（`capability`=任务对应值，`action`=`model3d_generate`/`model3d_split`/`image_matting`，`billable_units`=1，`resolution`=`''`），不经客户端 Outbox。

### 5.2 Rust（Lumina-E）

- `managed/types.rs`：`Adapter::query_value()` 追加 `relay`；`ModelCapability` 增三值；`RuntimeConfigModelWire.route`（`types.rs:311`）改为 `Option`，`delivery: "relay"` 的条目进入目录但不进入路由表，`into_public_and_route()`（`:367`）拆成对两类条目分别处理。
- `commands/relay.rs`（新）：
  ```text
  submit_model3d_job(req: { public_model_id, project_id, prompt?, style?, views?: { <view>: image_path }, params }) -> PublicRelayJob
  submit_model3d_split_job(req: { public_model_id, project_id, source_job_id }) -> PublicRelayJob
  submit_image_matting_job(req: { public_model_id, project_id, image_path }) -> PublicRelayJob
  get_relay_job(job_id) -> PublicRelayJob { job_id, task, status, error_code?, result?: { files: [{ role, format, index?, path }] } }
  cancel_relay_job(job_id)
  ```
  - 图片预处理：读本地图片 → 长边 >4096 或解码后 >5MB 时缩放/重编码（有透明通道用 PNG，否则 JPEG q90），短边 <128 返回 `invalid_input`；多视图非正视图强制 png/jpeg。
  - 下载：把 `image.rs:572 download_generated_image_bytes` 中的重定向策略（`:627-680`，跨 origin 停止并清空敏感头）抽成共用函数，生图与中转下载都调用它，生图行为与现有测试不变；图片元数据剥离仍只用于图片。
  - 成功后按 `files` 下载到 `projects/<id>/outputs/models/`（模型、部件、obj_zip）与 `outputs/images/`（预览、抠图结果走现有图片落盘函数）；沿用生图下载的重定向策略与「写前复核任务仍 running、会话 epoch 未变」。文件名 `model-<shortid>.<ext>`、`model-<shortid>-part-<n>.glb`。
  - `ai_generation_jobs` 加 `job_kind`（`image`|`relay`）列自愈；`relay` 行存 relay job id 与 task，不存任何上游信息。续查规则同生图。
  - `collect_image_paths_from_nodes`（`project_state.rs:159`）增 `modelUrl` 顶层键，并新增 `extraFiles[]`、`parts[]` 两个嵌套数组分支读取 `path`。
  - 白标扫描规则加 `tencentmaas`、`tokenhub`、`hy-3d`、`hunyuan`、`myqcloud`、`tencentcos`，只改 `scripts/check-white-label.mjs`（`white-label-allowlist.json` 规定只能为空）。

### 5.3 前端

- 域：`CanvasDataType` 加 `model3d`；`CanvasEdgeData.view3d`；`model3dGen`、`model3dResult`、`model3dSplit` 三种节点类型与数据接口；`nodeRegistry.ts` 定义（`agent.creatable=false`，只读字段）；`nodes/index.ts`；`nodeDisplay.ts`。
- 目录：`managedCatalogStore` 映射三种 capability。
- 应用层：`model3dGenerationRun.ts`（点生成即建占位结果节点并连线）、`model3dViewBinding.ts`（视角分配/互换/改接）、`imageMattingRun.ts`；续查复用 `generationJobRecovery`。
- UI 从 P3D Demo 迁移（见 §8）：`Model3DGenNode.tsx`、`Model3DViewStrip.tsx`、`Model3DParamsGrid.tsx`、`Model3DResultNode.tsx`、`Model3DSplitNode.tsx`、`Model3DViewerModal.tsx`、`Model3DDownloadMenu.tsx`；`UiSlider`、`UiSwitch` 进 `primitives.tsx`；i18n zh/en 同步。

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
