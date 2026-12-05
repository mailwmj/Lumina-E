# 3D 模型与 3D 组件拆分节点（方案 v2）

> 状态：草案 v2（按用户 2026-12-04 反馈重做交互：多视图、去背景、自动压缩、API 统一托管到 tranapi）。待 S0 实测与 R3D-c 调研结论回填 §7 后送计划评审。
> 证据：`.reports/R3D-a.md`、`.reports/R3D-a2.md`（上游协议）、`.reports/R3D-b.md`（代码地图）、`worktrees/Lumina-E/S0/.reports/S0.md`（实测，进行中）、`.reports/R3D-c.md`（去背景与多视图，进行中）。

## 1. 用户与场景

员工主要在 Lumina 里先生图（角色、道具、产品），再把图变成 3D。图通常带背景、尺寸大、只有正面。所以 3D 节点的核心不是「填参数」，而是**把画布上已有的图快速、正确地喂进去**：选哪张当正视图、补哪些视角、去掉背景、尺寸合规，然后少量关键参数，再生成。

主旅程：
1. 从图片节点拖出连线 → 推荐菜单选「3D 模型」，自动建 3D 节点并把这张图放进正视图。
2. 在 3D 节点视图条里补后/左/右等视角（从画布选图或本地上传，都会在画布上生成可见的图片节点并连线）。
3. 一键「去除背景」：原地把每个视角的源图换成透明底图（不新建节点、连线不变；一步可撤销）。（2026-12-05 用户改为原地替换，原「新建节点并改接连线」作废。）
4. 调任务类型、面数、纹理与格式 → 生成 → 右侧出现 3D 结果节点（预览图）→ 双击旋转查看、下载、接出组件拆分。

## 2. 调研结论（决定方案的事实）

| 事实 | 来源 |
|---|---|
| 3.6 只在 TokenHub：`/v1/api/3d/submit|query`，Bearer，`hy-3d-3.6`，文生/单图/多视图，并发 3 | 腾讯云 1823/141364、1823/130051 |
| prompt 与图片互斥；多视图视角 back/left/right/left_front/right_front/top/bottom，正视图走 `image_url`；`generate_type` Normal/Geometry；`face_count` 1000–2000000；`face_strict_mode`；`style`（仅文本）；`enable_pbr`/`seam_less`/`tex_res`/`tex_fmt`/`bake_lighting`（仅 Normal）；`ao_strength`（仅多视图+Normal）；`result_format` stl/usdz/fbx | 1823/141364 |
| 单边 128–5000；base64 ≤6MB，URL <10MB；多视图仅 jpg/png | 同上 |
| 组件拆分 `hy-3d-component` 只收 FBX 公网 URL，输出每部件一个 glb，并发 1 | 1823/137176 |
| 唯一可用的异步链路是生图；GLB 不能走图片下载管线；项目保存 GC 只认图片字段 | R3D-b §0、`project_state.rs:159` |

## 3. 单向门

1. **3D 与去背景 API 统一托管在 tranapi（服务端中转），不像生图那样把上游 Key 下发给客户端。** 理由：上游 Key 不离开服务器；拆分要用源任务的上游结果 URL（24h 有效），由服务端持有并编排（必要时先转 FBX）最简单；同一 Key 被全企业共用、上游并发只有 3/1，需要服务端排队；用量天然在服务端记账。否决：沿用「路由下发 + Rust 直连」（客户端无法提供公网 URL，拆分 24h 后不可用，多员工并发无排队）。记入 ADR 0004。结果文件仍由 Rust 直接下载上游预签名地址（与现有生图路由一致：上游信息只允许出现在 Rust 内存，不进 WebView/磁盘/日志）；否决 tranapi 流式代理下载（模型文件 7–60MB+，经东京 VPS 中转会使流量翻倍、下载变慢）。
2. **客户端只认 tranapi 的公开任务 id**：`ai_generation_jobs` 加 `job_kind`（`image` | `relay`）列自愈，上游 id/URL 不进客户端 SQLite。结果文件由 Rust 下载（tranapi 返回的下载地址只在 Rust 内存）落 `projects/<id>/outputs/models/`，白标命名。
3. **新依赖只加 `three`**（GLTFLoader + OrbitControls）。画布上只显示静态预览图，查看器弹窗是唯一 WebGL 上下文（Chromium 每页约 16 个上限）。若 S0 证实 glb 用 Draco/meshopt，解码器本地打包。
4. **新数据类型 `model3d`**，视角绑定存在连线数据 `CanvasEdgeData.view3d`（断线即解绑，不在节点里藏图片）。
5. **去背景是通用图片能力**：任何图片节点可用，原地替换该节点的图片为透明底图（2026-12-05 用户决定，红线 #2 的唯一例外；可撤销，原图文件随撤销历史滚出后由现有未引用图片清理删除）；3D 节点只是批量调用它。服务方用 TokenHub 多媒体工具 `image-cutout`（同一 Bearer Key，收 data URI base64，异步，输出透明底 PNG，约 0.01–0.16 元/张；1823/141384）。否决：数据万象 CI（要 COS 桶与签名）、本地/自托管开源模型（可商用的 BiRefNet/rembg 体积 170MB–1GB，CPU 慢）。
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
- **文本输入**：文本节点可以连进来作为提示词（与本地提示词框合并，规则同生图节点）。有图片时提示词框隐藏，本地提示词保留在节点数据里但不提交；只有当图片与**上游文本连线解析出非空内容**同时存在时才报 `NodeInlineError` 并禁止生成（上游两者互斥），不会因为隐藏的本地提示词把用户锁死。
- **视图条**：8 个 56px 方格，空格是线性图标 + 视角名，填充后显示缩略图（透明底用棋盘格底，去没去背景一眼可见）。正视图在放了其他视角时为必填，缺失则该格描红并禁止生成。
  - 连线进节点左侧唯一的图片端口，自动填入第一个空视角（正视图优先）；方格之间拖拽可互换视角。
  - 点空格：「从画布选择」（弹出当前画布所有带图节点的缩略图网格，点选即连线到该视角；现有 `ReferencePicker` 是提示词 @ 引用弹层且未被使用，不复用）/「本地上传」（在节点左侧生成上传节点并连线）。画布是图片唯一来源，节点里不藏图。
  - 悬停已填格：去除背景、定位来源、移除（断线）。
- **去除背景**：右上按钮批量处理所有未透明的视角；单格也可单独处理。实测上游不会自动去背景（背景会变成模型碎片），所以不透明的视角格右下角显示一个警告色小点（Tooltip 说明），点生成时若仍有不透明视角，弹一次确认「仍然生成 / 先去除背景」。原地替换各视角源图片节点的图，不新建节点、连线不变（全部视角处理完后在一次历史批内替换、一步撤销；失败的视角保留原图）。「不透明」指没有 alpha 通道或 alpha 全为 255。
- **自动压缩：不做开关，始终开启。** 提交时 Rust 按上游限制自动缩放与重编码（单边 ≤5000、体积达标、多视图转 png），用户无需理解限制；单边 <128 的图在方格上直接标错。
- **参数**：两列网格，按条件显隐而不是灰掉——白模隐藏全部纹理项；环境光遮蔽只在多视图出现；风格只在文生 3D 出现。只有术语项（严格面数、减少接缝、保留原图光照、环境光遮蔽）带 ⓘ Tooltip，其余不加说明文字。数值用等宽字体。范围、选项与默认值来自 tranapi 下发的模型 `options`。
- **节点可折叠参数区**（标题行折叠按钮，状态存节点数据），折叠后只剩视图条 + 一行参数摘要，方便大画布排布。
- **底部**沿用 `NODE_CONTROL_FOOTER_CLASS`：模型、数量（1–3，每个数量一个独立任务与结果节点）、生成。不显示积分。
- **生成中显示在产物节点上，与生图一致**（`ImageNode.tsx:262`）：点生成、提交成功后立即在右侧按数量创建「3D 结果」占位节点并连线（提交被拒则不建节点，错误显示在生成节点），进度遮罩 `NodeProgressOverlay`、失败态 `resolveNodeStatusSurfaceClass` 与重试/错误报告（`ImageGenerationFailureActions`）都在结果节点上；生成节点只在提交瞬间显示「提交中」，随后恢复可编辑、可再次生成。生成节点自身只承载输入校验错误（`NodeInlineError`）。组件拆分同理。

### 4.2 「3D 结果」节点 `model3dResult`

- 显示上游预览图；拆分结果右上角显示部件数。双击打开查看器。
- 工具条：查看、下载、组件拆分（建拆分节点并连线）。走现有 `SelectedNodeOverlay`→`NodeActionToolbar`（注册表 `capabilities.toolbar: true`），生成中隐藏；不做「加入对话」（本期 Agent 无 3D 能力）。
- **下载交互**（沿用图片节点的下载结构 `NodeActionToolbar.tsx`：无预设目录时直接弹系统另存为，有预设目录时弹菜单「另存为 + 预设目录列表」）：
  - 普通结果：菜单顶部加一行格式分段，只列本次实际拿到的格式（不选附加格式时为 GLB / OBJ，选了则为 GLB / FBX 等），默认选中生成时选的模型格式；只有一种格式且无预设目录时，点下载直接另存为。OBJ 以 zip 交付（含 mtl 与贴图）。
  - 拆分结果：下载内容为「全部部件」zip（`model-<id>-parts.zip`，内含 `part-1.glb`…）；单个部件在查看器部件列表每行的下载图标里下载。
  - 查看器右上同样有下载按钮，弹同一个菜单。
  - 文件名白标：`model-<id>.<ext>`；下载是本地文件复制，不再请求网络。
- 查看器 `Model3DViewerModal`：沿用 `ImageViewerModal` 外壳与动效；旋转/缩放/平移、重置视角、线框/白模切换；拆分结果左侧部件列表，点选高亮、可隐藏。

### 4.3 「3D 组件拆分」节点 `model3dSplit`

- 输入一个 `model3d`；**不重复显示模型预览图**（来源由连线表达），本体只有一行 `[标题] [模型 ▾] …… [拆分]`，宽 280–360px（英文不截断，模型 chip 可截断）；源已过期等错误用 `NodeInlineError`。
- 产出一个带 `parts[]` 的 `model3dResult`，不按部件拆成多个节点。
- 可拆分范围由 tranapi 决定：源任务的上游结果仍有效（约 24h）时直接拆；过期返回封闭错误码 `source_expired`，节点提示重新生成。

### 4.4 入口

- 新建菜单与连线推荐菜单：「3D 模型」「3D 组件拆分」（新图标键 `cube`）。从图片节点拖出连线即可在推荐菜单里建「3D 模型」，这是从 2D 进 3D 的主入口。
- 「以此图继续生成」保持现有一键直达，不改成菜单（避免影响 2D 主流程与其单测）。
- 图片节点工具条增加「去除背景」（L3-4）。

### 4.5 白标

- 模型显示名由管理员设为白标名，客户端不得出现「混元」「腾讯」「TokenHub」。白标扫描禁词（全方案统一 6 个）：`tencentmaas`、`tokenhub`、`hy-3d`、`hunyuan`、`myqcloud`、`tencentcos`。
- 文件名 `model-<shortid>.glb`、`model-<shortid>-part-<n>.glb`；下载/导出不含上游名。

## 5. 模块与接口

### 5.1 tranapi 中转契约（单向门；定稿后写入 `../tranapi/docs/contract.md` §1.7 与 `model-profiles.md`）

**目录下发**
- `models.capability` 增 `model3d`、`model3d_split`、`image_matting`；`providers.adapter_type` 增 `tokenhub_relay`（服务端专用，不下发）；`auth_type=bearer`。
- 迁移 `0003`：重建 `models` 与 `usage_events` 放宽 CHECK（`usage_events.capability` 增三值，`action` 增 `model3d_generate`/`model3d_split`/`image_matting`），数据原样保留；新建 `relay_jobs`。`src/db/types.ts` 同步。
- `GET /runtime-config`：仅当 `adapters` 查询参数**显式包含** `relay` 时下发中转模型；不传 `adapters`（`adaptersFilter === null`）时也**不**下发中转模型。过滤按「provider 为 `tokenhub_relay` ⇔ 客户端声明 `relay`」判断，不拿 adapter 名直接比对。中转条目无 `route`，带 `"delivery": "relay"`；`RuntimeModelEntry.route` 改为可选，`adminService.inspectUserRuntimeConfig`（`:1133`）与 `:1176` 的过滤同步处理。
- `options` 按 capability 区分 schema（image 保持现有 4 字段严格对象），PATCH 只改 `options` 时按已存 capability 校验：
  - `model3d`：`{ "inputs": ["text","image","multiview"], "generate_types": ["textured","geometry"], "face_count": {"min":1000,"max":2000000,"default":500000}, "styles": ["qinghuaci","china_style","sculpture","cartoon","cyberpunk"], "tex_resolutions": ["2k","4k","8k"], "tex_formats": ["png","jpeg","webp"], "model_formats": ["glb","obj","fbx","stl","usdz"], "max_outputs": 3 }`
  - `model3d_split`、`image_matting`：`{}`（后台保存与回显保持 `{}`，不转 `null`）。
- `request_profile`（服务端自用）：`{ "max_concurrency": 3 }`；拆分 `{ "max_concurrency": 1 }`；抠图 `{ "version": "1.0-flash", "max_concurrency": 10 }`；格式转换（拆分内部用）在拆分模型的 `request_profile.format_model`（默认 `hy-3d-format`）。

**任务接口**（Bearer access token；鉴权、停用、过期、`must_change_password=1 → 403 password_change_required` 与现有客户端接口一致）
- `POST /api/v1/client/relay-jobs`：只有这个「方法+路径」的请求体上限为 48MB，其余 `/api/v1/client/*`（含查询、取消）仍为 64KB——在 `app.ts:91` 处按方法与路径条件分派 `bodyLimit`，不是后挂一个中间件。
  ```json
  { "client_request_id": "<uuid v4>", "public_model_id": "studio-3d", "task": "model3d_generate",
    "input": { "prompt": "…", "style": "cartoon",
               "views": { "front": {"mime":"image/png","data":"<base64>"}, "back": {…}, "left": {…}, "right": {…},
                          "left_front": {…}, "right_front": {…}, "top": {…}, "bottom": {…} } },
    "params": { "generate_type": "textured", "face_count": 500000, "face_strict": false, "pbr": false,
                "tex_resolution": "4k", "tex_format": "png", "seamless": false, "keep_lighting": false,
                "ao_strength": 0, "model_format": "glb" } }
  ```
  - `task=model3d_split`：`input: { "source_job_id" }`，无 `params`；`task=image_matting`：`input: { "image": {"mime","data"} }`，无 `params`。
  - 校验（服务端是唯一闸门，上游不可信，见 §7）：`task` 与模型 capability 一致；`prompt`（≤1024 个 UTF-8 字符）与 `views` 二选一；`style` 只配 `prompt`；有 `views` 必须有 `front`；除 `front` 外有任一视角即多视图，且 `options.inputs` 含 `multiview`；`ao_strength ∈ [0,1]`，仅多视图且 `textured` 时可非 0；`geometry` 时纹理参数必须为默认值；枚举必须在该模型 `options` 内；`face_count` 在范围内；图片 mime：正视图 png/jpeg/webp、其他视角 png/jpeg，解码后 ≤ 4.5MB；`UNIQUE(user_id, client_request_id)`，并发重复提交只建一个任务、上游只提交一次。不合规 `400 invalid_input`，错误体统一为 `{ "error": { "code", "message", "details"?: { "field" } } }`（扩展 `errors.ts` 的 `AppError`/`errorBody` 与 `http.ts` 的 zod 错误，后台 `/admin/models` 校验错误同样带 `details.field`）。
  - 映射：`textured→Normal`、`geometry→Geometry`；`model_format=glb` 时服务端传 `result_format:"FBX"`（实测不加积分，得到 glb + fbx，后续拆分无需转换；S0c），其余转大写；`views.front→image_base64`，其余视角 → `multi_view_images[{view_type, view_image_base64}]`；**不适用的字段在上游请求体中完全缺省**（图生不带 `style`，单图/文生不带 `ao_strength`，白模不带任何纹理字段）。
  - 响应 `202 { "job_id", "status": "queued" }`。
- `GET /api/v1/client/relay-jobs/:id`（他人任务 404）→
  `{ "job_id", "task", "status": "queued"|"running"|"succeeded"|"failed"|"cancelled", "error": {"code","retryable"}?, "files"?: [{ "role": "model"|"preview"|"part"|"image", "format": "glb"|"obj_zip"|"fbx"|"stl"|"usdz"|"png", "index"?, "download_url", "expires_at" }] }`。`download_url` 是上游预签名地址，只允许出现在这个成功响应字段里（只进 Rust 内存）；服务端日志、错误响应、`relay_jobs` 表中一律不出现上游 host 与 URL。
- `POST /api/v1/client/relay-jobs/:id/cancel`（他人任务 404）：排队中 → 直接 `cancelled`、不计费；已提交上游 → 对客户端立即 `cancelled`，服务端继续跟踪上游到终态，按上游实际结果写用量（上游无取消接口，照常计费）。
- 封闭错误码（沿用现有 `ManagedErrorCode` 命名，额度类用现有 `quota_exceeded`）：`invalid_input`、`input_too_large`、`queue_full`（retryable）、`source_expired`、`source_not_found`、`quota_exceeded`、`upstream_rejected`、`upstream_failed`、`upstream_unavailable`（retryable）、`model_unavailable`、`job_not_found`。上游原始 code/message 不出服务端日志的脱敏字段之外；上游网络/DNS/TLS 异常（Node `fetch` 的 `err.cause` 含 host）记录前同样脱敏。

**服务端行为**
- 表 `relay_jobs`：`id`(uuid)、`enterprise_id`、`user_id`、`model_id`、`key_id`（外键一律 `ON DELETE SET NULL`）、`upstream_model_id`（提交时快照）、`task`、`status`、`client_request_id`、`upstream_job_id`、`source_job_id`、`intermediate_upstream_job_id`、`intermediate_upstream_model_id`、`error_code`、`created_at`、`submitted_at`、`finished_at`、`usage_recorded`。**不存图片、不存上游 URL、不存上游响应体**；请求体只在内存中保留到提交成功。有历史中转记录时删除企业/员工/模型/供应商/Key 仍成功。
- 排队：按 `(key_id, upstream_model_id)` 计并发（`request_profile.max_concurrency`），不同模型互不阻塞；内存队列上限：每模型 20 个、全局请求体总量 512MB，超出 `503 queue_full`；上游 `JobNumExceed` 视为未提交、留队并退避。单进程定时器推进队列与状态：查询上游间隔 ≥5s、结果内存缓存 5s。重启：`queued` 且请求体已丢失 → `failed`/`upstream_unavailable`；`running`（已有 `upstream_job_id`）→ 恢复轮询直到终态并计用量。
- 拆分：源须同一用户、`task=model3d_generate`、`succeeded`、`submitted_at` 起不超过 23h（出队提交时再查一次），否则 `source_expired`；他人/不存在 → `source_not_found`。用源任务快照的 `upstream_model_id` 与 `key_id` 重新查询源上游任务（用错模型查询会报「算法服务异常」，S0）；上游返回 `JobNotFound` 或 `JobNotExist`（两者同义，S0c）→ `source_expired`。有 `fbx` 直接提交组件拆分；没有则把 `glb` URL 交给格式转换（`format:"FBX"`，结果字段名为 `type`，S0c 实测；约 11s、5 积分），转换完成再拆分；中间任务 402 → `quota_exceeded`，其他失败 → `upstream_failed`；中间阶段同样支持重启恢复。
- 抠图：`POST /v1/wand/tool/image-cutout`（`image_url` 为 data URI、`version`），异步 `GET .../tasks/{id}`，结果 `output.file_url`。S0c 实测请求被正常解析，但账号未开通多媒体工具后付费（402 `401007`），返回结构未实测：B3a 先按文档实现 mock，G3 实测前需用户在控制台开通。
- 用量：中转任务终态由服务端写 `usage_events`（`capability`=任务对应值，`action`=`model3d_generate`/`model3d_split`/`image_matting`，`billable_units`=1，`resolution`=`''`），`usage_recorded` 保证只写一次，不经客户端 Outbox。客户端 `POST /usage/report` 只允许 `image`/`text` 模型：上报中转模型（无论 `action` 填什么，含 `generate`）一律 `rejected`（修 `usageService.ts:417-422`）；后台用量过滤枚举（`:23`）扩充三值，`UsagePage` 正确显示新 action。

### 5.2 Rust（Lumina-E）

- `managed/types.rs`：`Adapter::query_value()` 追加 `relay`；`ModelCapability` 增三值；`PublicModelOptions` 改为按 capability 区分（Rust 枚举 + TS 联合），3D options 全字段保留；`RuntimeConfigModelWire.route`（`:312`）改 `Option`，`delivery:"relay"` 条目进目录、不进路由表，`into_public_and_route()` 分两类处理。`ManagedErrorCode` 增 §5.1 新码，Rust、`src/commands/managed.ts` 与 zh/en 文案同步。
- `commands/relay.rs`（新）：
  ```text
  submit_model3d_job(req: { public_model_id, project_id, client_request_id, prompt?, style?, views?: { <view>: image_path }, params }) -> PublicRelayJob
  submit_model3d_split_job(req: { public_model_id, project_id, client_request_id, source_job_id }) -> PublicRelayJob
  submit_image_matting_job(req: { public_model_id, project_id, client_request_id, image_path }) -> PublicRelayJob
  get_relay_job(job_id) -> PublicRelayJob
  cancel_relay_job(job_id)
  export_model_file(req: { source_path, destination: { kind: "path", path } | { kind: "directory", path, file_name } }) -> String  // 纯写盘，返回最终路径
  export_model_parts_zip(req: { part_paths, destination: { kind: "path", path } | { kind: "directory", path, file_name } }) -> String
  PublicRelayJob { job_id, task, status: "running"|"succeeded"|"failed"|"cancelled", error: ManagedError|null,
                   recovery: PublicJobRecovery|null, result: { files: [{ role, format, index|null, path }] }|null }
  ```
  - 本地状态：tranapi 的 `queued` 与 `running` 在本地都记 `running`（与 `ai.rs:645 is_job_still_running` 一致）。每个 `job_id` 单飞锁（参照 `ai.rs:1375`）；任务记录 `owner_user_id`，当前账号不是 owner 时不查询、不改状态。
  - 提交走单独的 120s 超时（`control_plane.rs:15` 的 20s 只用于其余请求）；401 单飞刷新后**用同一 `client_request_id`** 重试一次；403 清会话（同现有）。
  - 图片预处理：解码后 >4.2MB 或长边 >4096 → 迭代缩放/重编码（有透明通道 PNG，否则 JPEG q90），每次缩放后复检短边 ≥128，否则 `invalid_input`；多视图所有视角（含正视图）禁 webp，转 png。
  - 下载：把 `image.rs:572 download_generated_image_bytes` 的重定向策略（`:627-680`）抽成共用函数，参数化 `max_bytes`（图片 50MiB 不变、3D 256MiB）与超时；生图行为与现有测试不变。多文件任务先全部下载到临时目录，全部成功后复核任务仍 running 且会话 epoch 未变，再整体原子移动到 `projects/<id>/outputs/models/`（模型、部件、obj_zip）与 `outputs/images/`（预览、抠图结果；PNG 走 `strip_image_metadata`）；任一失败或复核不过，删除本批临时文件，目标目录 0 残留。下载错误（`reqwest::Error` 含 URL）记录前脱敏。文件名 `model-<shortid>.<ext>`、`model-<shortid>-part-<n>.glb`。
  - 导出：系统另存为对话框由前端弹（沿用 `imageDownload.ts:20` 的 `save()` 与 `lastDownloadDirectory`，取消在前端返回 `cancelled`），Rust 命令只按给定路径或目录+文件名写盘（目录模式重名时自动加序号）。`export_model_parts_zip` 用 STORE（不压缩）模式手写 zip，CRC 用 `crc32fast`（已在依赖树中，提升为直接依赖），zip 内文件名 `part-1.glb`…；导出只做本地复制，不联网。
  - `ai_generation_jobs` 加 `job_kind`（`image`|`relay`）与 `owner_user_id` 列，在 `ensure_generation_jobs_table`（`ai.rs:226`）自愈；`relay` 行不存任何上游信息。
  - `collect_image_paths_from_nodes`（`project_state.rs:159`）增 `modelUrl` 顶层键与 `extraFiles[]`、`parts[]` 嵌套分支；`project_state.rs:500` 新建项目时创建 `outputs/models`。注意 `prune_unreferenced_images` 只扫 `app_data_dir/images/`，项目 `outputs/` 不会被清理。
  - 白标扫描 6 禁词只改 `scripts/check-white-label.mjs`。

### 5.3 前端

- 域：`CanvasDataType` 加 `model3d`；`CanvasEdgeData.view3d`；三种节点类型与数据接口（见卡片「数据形状」）；`nodeRegistry.ts`：`model3dGen` `targetInputLimits: { image: 8 }`、`model3dSplit` `{ model3d: 1 }`、`model3dResult` `capabilities.toolbar: true`、三者 `agent.creatable=false`。
- store：`canvasStore.ts` 新增带历史的连线数据写入（`addEdge` 可带 `data`；`updateEdgesData` 一次历史内交换/改接 `view3d`）；`normalizeNodes`（`:423`）对 `relayJobId` 与 `generationJobId` 同等保留 `isGenerating`；`Canvas.tsx` 增 `model3dResult` 续查 effect，复制粘贴时清掉进行中节点的 `relayJobId`。
- 目录：`managedCatalogStore` 映射三种 capability 与 3D options 联合类型。
- 应用层：`model3dGenerationRun.ts`（提交成功拿到 job 后建占位结果节点并连线；同步失败不建节点、错误留在生成节点）、`model3dViewBinding.ts`（视角分配/互换/改接的唯一写入方）、`imageMattingRun.ts`。
- `ImageGenerationFailureActions.tsx` 增可选 `onRetry`/`canRetry`（图片节点走默认逻辑，3D 结果传 3D 重试回调）。
- UI 从 P3D Demo 迁移（见卡片）；所有交互控件加 `nodrag nowheel`；`UiSlider`、`UiSwitch` 进 `primitives.tsx`；i18n zh/en 同步。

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

卡片、依赖图与逐卡验收见 `docs/plans/2026-12-05-3d-cards.md`（v2，已吸收 PR3 评审）。分工：后端（B3a、B3b、L3-1）`codex gpt-6.2-sol`；前端（B3-ui、L3-2~5）`antigravity gemini-4-neon`；独立探针、联调与杂项 `pi deepseek-flash`；评审 Carbon（计划评审 Neon）；任一模型额度不足时由 deepseek 兜底。G3 通过后部署 tranapi 并发版 Lumina-E（用户已授权）。
