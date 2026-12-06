# 光锥 3D 任务卡 v2

> 方案：`docs/plans/2026-12-06-guangzhui-3d.md` v2（下称「方案」，在 Lumina-E 仓库）。卡号：tranapi `B7a`、`B7b`，Lumina-E `L6`，联调 `G4`。
> 路由（用户 2026-12-06）：实现 `pi tb-ds/deepseek-flash` high；B7a+B7b 代码评审 `antigravity gemini-4-neon` high；独立测试 `pi tb-ds/deepseek-flash` high 新会话。
> 白标禁词（日志、客户端与管理端响应、库、产物、提交的测试样例中不得出现真实值）：`guangzhui`、`guangzhuinet`、`13218`、`hunyuan`、`hy-3d`、`comfyui`、`selfhost`，及原有 6 词。测试占位：`upstream.invalid`、`test-user-SENTINEL`、`test-pass-SENTINEL-<随机>`、`test-token-SENTINEL-<随机>`、上游报错 `UPSTREAM-MSG-SENTINEL`。
> mock 光锥一律用 `node:http` 本地服务（端口 0），按方案 §2 的真实响应形状建模。

## B7a — tranapi 光锥适配器核心与下载转发

- [角色] 你是 tranapi 服务端实现者。不要在整张卡提交并推送前结束回合。
- [边界] 只在 worktree `/home/mir/Documents/worktrees/tranapi/B7a`（分支 `card/B7a-guangzhui-core`，基于 `origin/main`）内工作；不访问真实上游；不部署。附 tranapi 公共条款（`git show origin/main:docs/agents/card-clauses.md`）。
- [背景] 必读：方案全文（`git -C /home/mir/Documents/Lumina-E show origin/main:docs/plans/2026-12-06-guangzhui-3d.md`）；`src/db/types.ts`、`src/routes/adminSchemas.ts`、`src/services/tokenhubClient.ts`、`src/services/relayService.ts`、`src/services/runtimeConfig.ts`、`src/services/usageService.ts`、`src/routes/client.ts`、`src/app.ts`、`src/crypto/`、`test/relayFixture.ts`、`test/relay.test.ts`、`test/relay-split.test.ts`、`docs/contract.md` §1.7。
- [目标] 光锥模型能经 `/relay-jobs` 提交、续查、经 `relay-files` 票据下载；用量与白标正确；TokenHub 行为不变。
- [范围]
  - **第一个提交单独推送**，只含：`src/db/types.ts`（`AdapterType` 加 `guangzhui_relay`，导出 `RELAY_ADAPTERS`、`isRelayAdapter`）、`src/routes/adminSchemas.ts`（适配器枚举；`model3dOptionsSchema` 加 `face_count.choices`、`extra_params` 及方案 §3.3 的结构校验），提交信息 `feat: add guangzhui_relay adapter type and 3D option fields`。之后 B7b 会基于它并行开发，**此后本卡不再改这两个文件**（如必须改，停下报告）。
  - 新增 `src/services/guangzhuiAuth.ts`、`src/services/guangzhuiClient.ts`、`src/services/relayFiles.ts`；修改 `relayService.ts`、`runtimeConfig.ts`（`:166`、`:217` 改 `isRelayAdapter`）、`usageService.ts`（`:534` 改 `isRelayAdapter`；`recordRelayUsage` 光锥计费规则）、`routes/client.ts`、`app.ts`（日志脱敏）、`deploy/nginx-luminae.conf`。
  - 可改既有测试：`test/relay.test.ts`、`test/relay-split.test.ts`、`test/runtime-config.test.ts`、`test/usage.test.ts`（仅为新枚举/字段更新断言）。不加迁移；不改 TokenHub 请求体。估算 1200 行（含测试）。
- [步骤] 1. 第一个提交并推送；2. 验收写成失败测试；3. 实现；4. 自检 `npm run typecheck && npm test && npm run build`。
- [验收]
  1. 选项结构：`choices` 不升序、重复、越界、`default` 不在其中 → 模型保存 `400`，`details.field` 指向对应路径；缺两字段的旧 options 保存与 runtime-config 下发结果与 main 逐字节相同（快照测试）。
  2. 中转识别：光锥模型出现在 `runtime-config`（客户端声明 `adapters=relay` 时），下发项无 `route`、无任何凭据；客户端 `POST /usage/report` 上报光锥模型用量 → `rejected`。
  3. 通用参数校验（TokenHub 同样生效）：`extra_params: ['pbr']` 的模型提交 `seamless: true` → `400 invalid_input` `params.seamless`；`face_strict`、`keep_lighting`、`ao_strength` 同理；`choices` 存在时 `face_count: 300000` → `400` `params.face_count`；字段缺省模型现有测试全绿。
  4. 提交映射（mock 断言收到的路径、每个字段值、每个文件字节）：仅正视图 → `/api/v1/hunyuan3d/single` 只有 `front`；正视+`left_front`+`back` → `/multiview`，文件字段恰为 `front`、`left45`、`back`；`1500000` → `"1.5M"`；`"4k"` → `"4K"`；geometry 不带任何纹理字段；`Idempotency-Key` 与 `client_task_id` = tranapi 任务 ID；无 `request_profile.capability` 时不带 `capability`；`task_id` 为 `"../x"` → 任务 `upstream_failed`。
  5. Token：①两个任务同时提交只登录 1 次；②其中一个调用方 signal 中止，另一个仍拿到 Token；③业务请求 `401` 一次 → 重登并重试成功；连续两次 `401` → 不再重试，提交 `upstream_unavailable`；④`invalidate` 传入旧 Token 时不删除已刷新的新 Token；⑤登录 `401 invalid_credentials` 后 10 分钟内（假时钟）不再请求登录，任务 `upstream_unavailable`；修改 Key（`updated_at` 变化）后立即可登录，不受旧冷却影响；⑥剩余 < 1 小时提交前刷新。
  6. 错误映射：提交 `402` → `quota_exceeded`；`429`、`503 ai3d_submit_failed` → 仍 `queued`，mock 随后 `202` 后任务继续；`400` → `upstream_rejected`；查询 `phase: failed` → `upstream_failed`；查询 `404` → `upstream_failed`；查询 `500`、连接拒绝、`sync_ok: false` + `running` → 仍 `running`，之后 mock 返回 `completed` → `succeeded`；提交后 2 小时（假时钟）未终态 → `upstream_failed`。
  7. 产物：`outputs` 含 `model.glb`、`thumbnail.png`、`preview.gif` → 响应 `files` 恰为 1 个 `model/glb` + 1 个 `preview/png`；`download_url` = `https://<Host>/api/v1/client/relay-files/<ticket>`（带 `X-Forwarded-Proto: https`；不带时取请求协议）；`Host: evil/..` 等非法值 → `400`；`model.obj` 或无模型文件 → `upstream_failed`；`output_id` 为 `"1/../2"` 或负数 → 忽略该文件。
  8. 下载：有效票据 → mock 收到带 Bearer 的 `/api/v1/tasks/{id}/outputs/{oid}`，回传 ≥ 8 MiB 随机数据 sha256 一致；mock 分块慢发时首块在 mock 结束前到达客户端（证明流式）；`Content-Length` > 256 MiB → 拒绝且不读完；未声明长度且实际超 256 MiB → 断流。以下一律 `404` 且响应体逐字节相同：篡改签名、截断票据、三段票据、非 base64、签名长度不同、过期（假时钟）、把 A 任务票据里的 `j` 改成 B 任务（签名不符）、任务不存在、任务 `failed`/`cancelled`、任务属 TokenHub。上游 `401` → 重登一次后成功；上游 `500` → `502` 通用体。无需 `Authorization` 头。
  9. 拆分：源属光锥 → `400 invalid_input` `input.source_job_id`；TokenHub 源拆分测试全绿。
  10. 用量：光锥成功 → 1 条 `billable_units=1`、`billing_spec.result_format: "glb"`；上游失败 → 0；拿到上游 ID 后取消、上游随后完成 → 1，随后失败 → 0；**tranapi 重启**（重建 service，清空内存 Token 与 pending）后运行中任务继续查询，完成/失败计费同上。
  11. 白标：对上述全部用例捕获 `console.*` 与 logger 输出、扫描临时 SQLite 与 `-wal`、所有客户端响应体：不含 mock host、`test-user-SENTINEL`、`test-pass-SENTINEL-*`、`test-token-SENTINEL-*`、`UPSTREAM-MSG-SENTINEL`；访问日志中 `relay-files` 路径为 `:ticket`，不含票据原文。
  12. nginx：新 location 含 `proxy_buffering off` 与 `proxy_read_timeout 300s`，并有注释。
- [停止条件] 同一项 3 种做法失败即停并报告；不改验收、不跳检查、不用 sleep/重试让测试通过；范围外检查失败 → 提交已完成工作后 NEEDS-INPUT。
- [交付] 分支 `card/B7a-guangzhui-core`；`.reports/B7a.md` 含逐条证据与新增导出接口（签名 + file:line）；回复首词 DONE/PARTIAL/NEEDS-INPUT/STUCK，≤1200 字。

## B7b — tranapi 光锥管理面（校验、Key、连通性、admin-ui、文档）

- [角色] 你是 tranapi 管理面实现者。不要在整张卡提交并推送前结束回合。
- [边界] worktree `/home/mir/Documents/worktrees/tranapi/B7b`，分支 `card/B7b-guangzhui-admin`，**基于 `origin/card/B7a-guangzhui-core` 的第一个提交**（lead 给出哈希）；不改 `src/db/types.ts`、`src/routes/adminSchemas.ts`（B7a 拥有；缺东西停下报告）；不改 B7a 范围内文件。附 tranapi 公共条款。
- [背景] 必读：方案 §3.1、§4.1 的 `adminService.ts`/`admin-ui`/文档条目；`src/services/adminService.ts`（`:126` 长度校验、`:430` 适配器鉴权、`:958` 连通性、模型与供应商增改、`applyManifest`）、`src/crypto/cipher.ts`（`computeKeyHint`）、`admin-ui/src/features/providers/schema.ts`、`admin-ui/src/features/models/ModelDialog.tsx`、`docs/contract.md`、`docs/model-profiles.md` §4、`docs/admin-guide.md`。
- [目标] 管理员只能以正确形状配置光锥供应商、Key 与模型；Key 不泄露密码片段；文档与契约同步。
- [范围] `adminService.ts`、Key hint 的计算调用处（不改 `computeKeyHint` 对其他适配器的结果）、`admin-ui` 供应商 schema 与对话框提示、模型 options 提示、`docs/contract.md`、`docs/model-profiles.md`、`docs/admin-guide.md`。可改既有测试：`test/admin.test.ts`、`admin-ui/src/features/providers/schema.test.ts`、`admin-ui/src/features/models/payload.test.ts`、`admin-ui/test/model3d-options.test.ts`（仅新枚举/字段）。估算 600 行（含测试）。
- [验收]
  1. 供应商 `guangzhui_relay` + `auth_type` 非 bearer → `400`；光锥供应商下建 `image`/`text`/`model3d_split`/`image_matting` 模型 → `400`；把已有 `image` 模型的 `provider_id` 改到光锥供应商 → `400`；把挂有 `image` 模型的供应商 `adapter_type` 改为 `guangzhui_relay` → `400`；`applyManifest` 同样拒绝。
  2. 光锥模型 options：`choices` 缺失或含 `300000`、`extra_params` 缺失或含 `ao_strength`、`inputs` 含 `text`、`styles` 非空、`model_formats` 含 `obj`、`tex_resolutions` 含非法值 → `400` 字段级错误；方案示例 options 保存成功并原样回显。
  3. Key：`abc`（无冒号）、`:pw`、`user:` → `400`；`u:p`（短）→ 保存成功；`user12345678:test-pass-SENTINEL-x` → `key_hint` 为 `5678`；新建、替换、列表、详情、用量明细、Toast 数据源中不出现密码的任何长度 ≥ 3 的子串（测试遍历断言）；其他适配器 `key_hint` 规则不变。
  4. 连通性：mock 登录成功 → `ok: true`；`401` → `{ ok: false, http_status: 401 }`；响应不含 `UPSTREAM-MSG-SENTINEL`；只发 1 次登录请求。
  5. admin-ui：适配器下拉含新类型，选中时 Key 输入提示「账号:密码」；模型 options 提示包含两个新字段；`npm --prefix admin-ui run check:ui && npm run build` 通过；新建供应商、Key、模型对话框截图各一张放 `.reports/B7b/`。
  6. 文档：`contract.md` 适配器枚举与约束、`relay-files`（票据、24 小时、404 统一、502、日志脱敏）、两个新选项字段、拆分限制、光锥用量规则；`model-profiles.md` §4 光锥 options 完整示例（五档、`extra_params: ["pbr","seamless"]`、`inputs: ["image","multiview"]`、`model_formats: ["glb","fbx","stl","usdz"]`）与 `request_profile` 示例 `{"max_concurrency":2}`；`admin-guide.md` 配置步骤（含成本价 0.8 元 = `unit_price: 8000`）。
- [停止条件]、[交付] 同 B7a；分支 `card/B7b-guangzhui-admin`，报告 `.reports/B7b.md`。

## L6 — 客户端 3D 面数档位、按模型隐藏参数、中转下载超时

- [角色] 你是 Lumina-E 实现者（TS + 少量 Rust）。不要在整张卡提交并推送前结束回合。
- [边界] worktree `/home/mir/Documents/worktrees/Lumina-E/L6`，分支 `card/L6-model3d-choices`，基于 `origin/main`；不运行 `npm run dev`/`tauri dev`。附 Lumina-E 公共条款（`git show origin/main:docs/agents/card-clauses.md`）。
- [背景] 必读：方案 §3.3、§4.2；`src/commands/managed.ts`、`src-tauri/src/managed/types.rs`、`src-tauri/src/managed/state.rs` 测试 `model3d_accepts_unknown_options_and_face_count_fields`、`src/features/managed/managedModelMapping.ts`（`extractModel3dOptions`）、`src/features/canvas/application/model3dGenerationRun.ts`（`normalizeModel3dParamsForOptions`、`relayParams`）、`src/features/canvas/nodes/Model3DGenNode.tsx`（切模型 `:395-403`）、`src/features/canvas/ui/Model3DParamsGrid.tsx` 及测试、`src-tauri/src/commands/relay.rs`（`poll` `:384`、`stage_files`）、`docs/DESIGN.md`。
- [目标] 目录有 `face_count.choices` 时面数显示为档位单选；`extra_params` 未列出参数不显示且按默认值提交；两字段缺省时界面与提交与现在完全相同；中转产物下载超时 300 秒。
- [范围] 上述文件及其测试、i18n（若需）。主代码 ≤ 220 行（测试另计）；只用现有 `MODEL3D_SEGMENTED_GROUP_CLASS`、`MODEL3D_OPTION_ACTIVE_CLASS`/`IDLE_CLASS`、`SwitchCell`、`UiSelect`，不新建组件文件；不重写现有滑杆、开关、格式选择、视图绑定逻辑。
- [步骤] 1. 验收写成失败测试；2. 实现；3. 自检：`npx tsc --noEmit`、`npx vitest run src/features`、`cd src-tauri && CARGO_TARGET_DIR=/home/mir/.cache/lumina-e-target CARGO_BUILD_JOBS=6 cargo test managed:: commands::relay`、`npm run build`、`npm run check:white-label -- dist`。
- [验收]
  1. Rust：目录含 `choices: [50000, 500000]` 与 `extra_params: ["pbr"]` → `catalog()` 序列化保留两字段；缺省时不出现这两个键（原测试仍绿）。
  2. 端到端映射：从原始 `PublicModel` JSON（含两字段）经 `managedModelMapping` 得到的定义仍含两字段（单测）。
  3. 归一化：`choices = [50000, 500000, 1000000]`、`default = 500000`：已存 `300000` → `500000`；`1000000` → 保持；`null` → `500000`。`extra_params: ['pbr','seamless']` 且已存 `faceStrict/keepLighting: true`、`aoStrength: 0.5` → 提交参数 `face_strict: false`、`keep_lighting: false`、`ao_strength: 0`，`pbr`、`seamless` 保持用户值。`extra_params` 缺省 → 输出与改动前逐字段相同（现有用例 + 一条全开关用例）。
  4. 切模型：节点在 TokenHub 模型下 `faceCount: 300000`、`aoStrength: 0.5`，经节点下拉切到带 `choices`/`extra_params` 的模型 → 写入节点的 `params.faceCount === 500000`、`aoStrength === 0`；再切回 TokenHub → 不报错，`faceCount` 在其范围内（组件测试，通过真实下拉 change 事件，目录数据来自验收 2 的映射结果）。
  5. 界面（有 choices）：radiogroup 按钮文字依次 `50K`、`500K`、`1M`、`1.5M`、`2M`，当前值 `aria-checked=true`；点击 `1.5M` → `onChange({ faceCount: 1500000 })`；不渲染面数滑杆与数字输入框；折叠摘要含 `1.5M`。
  6. 界面（`extra_params: ['pbr','seamless']`、多视图、textured）：不渲染「严格面数」「保留光照」「AO 强度」，渲染 PBR、无缝；字段缺省时五项与现在一致（现有测试全绿）。
  7. 下载超时：`poll` 传给下载闭包的 timeout 为 300 秒（经 `poll_with_download` 注入的闭包断言）；图片生成等其他路径的 `async_timeout` 不变。
  8. 截图：带 choices + extra_params 的节点展开态、TokenHub 模型展开态各一张（测试渲染截图即可），放 `.reports/L6/`。
- [停止条件]、[交付] 同 B7a；分支 `card/L6-model3d-choices`，报告 `.reports/L6.md`。

## G4 — 真实上游联调与独立测试（B7a、B7b、L6 评审通过后）

- [角色] 你是独立测试者，未参与实现。先按方案与卡片写自己的探针，再看实现者测试。
- [边界] 只在 worktree `/home/mir/Documents/worktrees/Lumina-E/G4` 与 `/home/mir/Documents/worktrees/tranapi/G4` 内工作；tranapi 只在本机 `127.0.0.1`、临时 SQLite；真实账号只在运行时从 lead 指定的本机文件读取，不写入仓库、报告、日志；**积分预算 ≤ 240（最多 3 次成功）**，任何失败不重试循环，超预算即停。注意：本机直连上游下载很慢，下载链路只经 tranapi 验证。
- [背景] 复用 `probe/G3-real-upstream` 分支的 `src-tauri/src/commands/relay/g3_live.rs`、tranapi `scripts/g3-recorder.mjs`、`scripts/g3-scan.mjs`、`scripts/g3-multiview.py` 的方法；B7a、B7b、L6 合并后的提交（lead 给出）。
- [验收]
  1. 单图 textured GLB 50k：经 Lumina-E Rust 真实链路（提交 → 续查 → 经 `relay-files` 下载 → 落盘）成功；GLB 魔数 `glTF` 且可被 `three` GLTFLoader 解析；预览 PNG 无 EXIF/ICC/tEXt。
  2. 多视图 geometry STL（正视+左+背）：成功；tranapi 录到的上游请求字段名恰为 `front`、`left`、`back`（不录文件内容）。
  3. 下载转发：#1 产物经 `relay-files` 下载两次 sha256 一致；篡改票据 → 404；访问日志无票据原文。
  4. 白标：录制器 JSONL、客户端 SQLite/WAL、日志、产物目录、tranapi 日志与库：禁词 + 上游 host + 账号名 + Token 0 命中。
  5. 计费：成功 N 次 → tranapi 用量 N 条 `billable_units=1`；上游余额差 = 80 × N（报告只写差值）。
  6. 服务端对非档位面数、不支持参数返回字段级错误（不扣费）。
- [交付] `.reports/G4.md`；回复规则同 B7a；探针代码不进 main。
