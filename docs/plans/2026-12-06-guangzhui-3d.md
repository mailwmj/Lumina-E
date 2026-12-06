# 光锥 3D 作为第二个 3D 上游（方案 v2）

> 状态：v2，已吸收计划评审（`agy gemini-4-neon` high，BLOCK 6 项，全部采纳，见 §8）。卡片见 `docs/plans/2026-12-06-guangzhui-3d-cards.md`。
> 证据：lead 实测（2026-12-06，本机与东京 VPS，§2）；上游文档由用户提供（服务版本 1.30.3）。
> 「光锥」只出现在内部文档、tranapi 服务端代码与测试；客户端代码、WebView、日志、产物一律不出现。

## 1. 终态

- 管理员在 tranapi 后台新建 `guangzhui_relay` 供应商，Key 填「账号:密码」，再建一个 `model3d` 模型；员工的「3D 模型」节点模型下拉里多出这个模型，与 TokenHub 模型并存。
- 选中光锥模型：只能单图或多视图；面数是档位按钮（50K / 500K / 1M / 1.5M / 2M）；不显示「严格面数」「保留光照」「AO 强度」；模型格式 GLB / FBX（无 OBJ、STL、USDZ）。TokenHub 模型界面与行为不变。
- 生成、续查、下载、预览、查看器与现有 3D 结果一致；产物经 tranapi 边下边转，客户端拿不到光锥地址与 Token。
- 光锥生成的模型不能拆分：`400 invalid_input`（`details.field: "input.source_job_id"`）。
- 用量：光锥任务仅在上游完成时 `billable_units=1`，否则 0；成本价由管理员配「光锥供应商 × model3d_generate」0.8 元。

不做：文生 3D、`LowPoly`、员工可选 `rapid`（只在 `request_profile`）、`delight`、指定账号路由、余额展示、跨上游拆分、光锥抠图、OBJ。

## 2. 实测结论（lead，2026-12-06）

| 项 | 结论 |
|---|---|
| 登录 | `POST /api/auth/login` 200，`expires_in` 604800；响应另含 `device_info`、`email` 等，只取 `token`、`expires_in` |
| 错误体 | `{"error":{"code","message"}}`；坏 Token `401 unauthorized`；面数 `400 invalid_face_count`；单图带背面 `400 invalid_route`；格式 `400 bad_request`；不存在任务 `404 not_found` |
| 校验 | 参数错误在入队前返回，不扣费 |
| 提交 | `202`，`task.task_id` 为数字字符串（`"4139"`），`status: running`；同 `Idempotency-Key` 重放 `200` 同一 `task_id`，不另扣费 |
| 能力接口 | `GET /capabilities` 两次 90 秒超时：**不调用** |
| 账号池 | `GET /accounts` 返回 24 个个人账号，`model: "hy-3d-3.1"`，每个每天 2–5 次：**不调用** |
| 耗时 | 单图 textured GLB 500k、四视图 Geometry 50k 各约 6 分钟 |
| 产物 | `outputs[]` = `{ output_id: number, filename, size, download_url: "/api/v1/tasks/{task}/outputs/{output_id}" }`；textured GLB → `model.glb`（19.6 MB）+ `thumbnail.png`；Geometry OBJ → 单个 `model.obj`（非压缩包）+ `thumbnail.png` |
| 下载 | 直接 `200`，无 302；带 `Content-Length`、`Accept-Ranges`；无 Token `401` |
| 速度 | 光锥 → 东京 VPS 5.8 MB/s（19.6 MB 用 3.4 s）；东京 VPS → 本机约 1.8 MB/s；本机直连光锥约 14 KB/s（与方案无关） |
| 扣费 | 两次成功 800 → 640，每次 80，仅成功扣 |
| 格式（G4 补测） | 三视图 Geometry `stl` 连续两次在生成阶段 `failed`，上游文案为「只支持从官网作品恢复 GLB、FBX 或 OBJ 贴图模型」，不扣费：光锥只开放 `glb`、`fbx` |
| VPS 连通 | `:13218` 正常 |

## 3. 单向门

1. **适配器形态**：`adapter_type: "guangzhui_relay"`、`auth_type: "bearer"`，只能建 `model3d` 模型。Key 存「账号:密码」（`^[^:\s]+:.+$`，按第一个 `:` 切分），不套用 ≥16 字符规则；`key_hint` 取账号末 4 位，绝不含密码字符。不改 DB。中转适配器集合统一由 `db/types.ts` 的 `RELAY_ADAPTERS` / `isRelayAdapter()` 判断，替换全部写死 `tokenhub_relay` 的地方（`runtimeConfig.ts:166,217`、`relayService.ts:257,380`、`usageService.ts:534`、`adminService.ts:430,958`）。否决：新凭据表（为一个供应商改 schema）。
2. **下载转发（边下边转）**：tranapi 新增无需会话的 `GET /api/v1/client/relay-files/:ticket`。票据 = `base64url(JSON{j: jobId, o: outputId, e: expSec}) + "." + base64url(HMAC-SHA256(k, 前段))`，`k = HKDF(masterKey, "relay-files")`，签发后 24 小时有效。查询接口在**响应时**按校验后的 `proto/host` 现签绝对 URL（后台缓存只存 `outputId`）。依据 §2 测速，不落 VPS 磁盘。否决：客户端带会话下载（两套下载路径）；落盘（多存储与清理，测速不需要）。
3. **3D 选项扩展**（跨仓契约，缺省时与现在完全相同）：
   - `face_count.choices?: number[]`：升序去重，每项在 `[min, max]` 内，`default` 在其中。存在时客户端显示档位，服务端要求 `params.face_count ∈ choices`。
   - `extra_params?: Array<'face_strict'|'pbr'|'seamless'|'keep_lighting'|'ao_strength'>`：缺省 = 全部支持。未列出的参数客户端不显示、提交默认值；服务端要求未列出参数为默认值（`false`/`0`），否则 `400 invalid_input`，`details.field: "params.<名>"`。
   否决：服务端就近取整或静默忽略（所见非所得）。
4. **拆分不跨上游**：源任务的供应商不是 `tokenhub_relay` → `invalid_input`。

## 4. 模块与接口

### 4.1 tranapi（B7a 核心 / B7b 管理面）

- `db/types.ts`（B7a 首个提交）：`AdapterType` 加 `guangzhui_relay`；`RELAY_ADAPTERS`、`isRelayAdapter(a)`。`adminSchemas.ts`：适配器枚举、`model3dOptionsSchema` 两个新字段及其结构校验。
- `src/services/guangzhuiAuth.ts`（B7a）：
  - `getToken(cred: { keyId, keyUpdatedAt, username, password }, upstream)`：缓存、单飞、冷却都以 `(keyId, keyUpdatedAt)` 为键；登录请求用服务级 signal（单个调用方中止不影响共享登录）；剩余 < 1 小时刷新；`device_name: "relay-client"`。
  - `invalidate(keyId, keyUpdatedAt, token)`：只在缓存 Token 等于传入值时删除。
  - 登录 `401 invalid_credentials`、`403 admin_account`、`403 account_disabled`、`429 login_locked` → 该键冷却 10 分钟（假时钟可测），期间直接失败不发请求。
  - Token、密码不进日志、库、响应、错误对象（错误只带分类码）。
- `src/services/guangzhuiClient.ts`（B7a）：返回 `tokenhubClient.ts` 同款 `SubmitResult` / `QueryResult` / `RelayFile`（共享类型可从 tokenhub 文件导出），外加 `outputId`。
  - 业务请求统一包装：收到 `401` → `invalidate` + 重登 + **重试一次**；第二次仍 `401` → 失败（不循环）。
  - `submit`：只有 `front` → `/api/v1/hunyuan3d/single`，否则 `/multiview`；文件字段 `front`、`back`、`left`、`right`、`top`、`bottom`、`left45`（← `left_front`）、`right45`（← `right_front`），文件名 `<字段>.<png|jpg|webp>`；`face_count` 档位串（`50000→50k`、`500000→500k`、`1000000→1M`、`1500000→1.5M`、`2000000→2M`）；`output_format`（`glb|fbx`）；`generate_type`（`Normal`/`Geometry`）；textured 时 `enable_pbr`、`texture_resolution`（大写）、`texture_format`、`seamless_texture`；`request_profile.capability` 存在时带上；头 `Idempotency-Key` 与字段 `client_task_id` = tranapi 任务 ID；超时 120 秒。`task_id` 须匹配 `^\d{1,20}$`，否则 `upstream_failed`。
  - 提交错误：`402` → `quota_exceeded`；`429`、`503 ai3d_submit_failed`、`503 ai3d_unavailable` → `busy`（现有退避）；其他 `5xx`/网络 → `upstream_unavailable`；`400` → `upstream_rejected`；`403` → `upstream_unavailable`。
  - `query`：`GET /api/v1/hunyuan3d/tasks/{id}`；`phase` `started`/`running`，或 `sync_ok === false` 且非 `completed` → pending；**`5xx`、网络错误、401 重登失败 → pending（不判失败）**；`completed` → `filename` 扩展名 `glb|fbx` → `model` 文件（`output_id` 须为正整数），`thumbnail.png` → `preview`，其余忽略，无模型文件 → `upstream_failed`；`phase: failed` / `status: cancelled` → `upstream_failed`；`404` → `upstream_failed` + `jobMissing`。提交 2 小时后仍未终态 → `upstream_failed`。`error_message` 不外传、不记日志。
  - `download(upstreamJobId, outputId)`：`GET /api/v1/tasks/{id}/outputs/{outputId}`（两段都已校验为数字），`redirect: 'error'`，返回响应流与 `Content-Length`。
- `relayService.ts`（B7a）：`upstream()` 返回 `{ adapter, keyId, keyUpdatedAt, baseUrl, apiKey/credentials, extraHeaders }`；提交/查询按适配器分派；`generationPayload` 拆为通用校验（含 §3.3）+ 各上游映射；`splitSource` 按 §3.4；缓存的光锥文件只存 `outputId`。
- `relayFiles.ts` + `routes/client.ts`（B7a）：`signRelayFile` / `verifyRelayFile`（格式不对、段数不对、base64 非法、签名长度不同、过期 → 统一 `null`，不抛异常）；`GET /relay-jobs/:id` 对光锥任务现签 `download_url`：`proto` 仅接受 `X-Forwarded-Proto` 的 `http`/`https`，否则取请求 URL 协议；`host` 须匹配 `^[A-Za-z0-9.-]+(:\d{1,5})?$`，否则 `400 invalid_input`。下载路由：票据有效 → 任务存在、`status === 'succeeded'`、属光锥 → 调 `download`，回传流（`Content-Type: application/octet-stream`、`Content-Length`），超过 256 MiB（声明或实际）→ 拒绝或断流；其他 → `404 not_found`（同一响应体）；上游失败 → `502` 通用错误体。
- `app.ts`（B7a）：访问日志把 `/api/v1/client/relay-files/<ticket>` 记为 `/api/v1/client/relay-files/:ticket`。
- `usageService.ts`（B7a）：`:534` 改 `isRelayAdapter`（客户端不能上报中转用量）；`recordRelayUsage` 的 `billable_units`：光锥 = 上游已到 `completed` 为 1，否则 0（需在 `relay_jobs` 可判定的字段上实现，如复用已有列或在 `finish` 时传入；不加迁移）；TokenHub 不变。`billing_spec.result_format` 记实际 `output_format`（如 `"glb"`）。
- `adminService.ts`（B7b）：`guangzhui_relay` 只允许 `auth_type: bearer` 与 `capability: model3d`，在新建/修改供应商（改 `adapter_type`）、新建/修改模型（改 `provider_id`）、`applyManifest` 全路径校验；保存光锥模型时：`face_count.choices` 必填且 ⊆ 五档，`extra_params` 必填且 ⊆ `['pbr','seamless']`，`inputs` ⊆ `['image','multiview']`，`styles` 为空，`tex_resolutions` ⊆ `2k/4k/8k`，`tex_formats` ⊆ `png/jpeg/webp`，`model_formats` ⊆ `glb/fbx`。Key 格式与 `key_hint`（§3.1）。连通性测试：登录一次，成功 `ok: true`，失败 `ok: false` + 上游 HTTP 状态，不带上游文本。
- `admin-ui`（B7b）：适配器选项、Key 输入提示「账号:密码」、模型 options 提示补两字段。
- 文档（B7b）：`docs/contract.md`、`docs/model-profiles.md` §4、`docs/admin-guide.md`。nginx（B7a）：`location ^~ /api/v1/client/relay-files/ { proxy_buffering off; proxy_read_timeout 300s; ... }`。

### 4.2 Lumina-E（L6）

- `src/commands/managed.ts`、`src-tauri/src/managed/types.rs`：两个可选字段（Rust `Option`，`skip_serializing_if`）。
- `src/features/managed/managedModelMapping.ts` `extractModel3dOptions`：透传 `face_count.choices`（数字数组）与 `extra_params`（字符串数组）。
- `model3dGenerationRun.ts` `normalizeModel3dParamsForOptions`：有 `choices` 时不在其中的 `faceCount` → `default`；有 `extra_params` 时未列出参数取默认值。
- `Model3DGenNode.tsx`：切换模型时用**新模型**的 options 归一化 `params`（现为旧模型，`:401`）。
- `Model3DParamsGrid.tsx`：有 `choices` 时面数行改为档位单选（复用 `MODEL3D_SEGMENTED_GROUP_CLASS`，占两列），无滑杆与输入框；按 `extra_params` 隐藏开关；摘要显示档位文字。
- `src-tauri/src/commands/relay.rs`：中转产物下载超时改为独立常量 300 秒（现用 `env.async_timeout` 60 秒），只影响中转下载。

## 5. 风险

| 风险 | 处理 |
|---|---|
| 上游是个人账号池，随时减产或停服 | 与 TokenHub 并存；`max_concurrency` 默认 2 |
| 登录被锁 | 冷却 10 分钟；连通性测试只登录一次 |
| 大模型文件接近下载超时 | 客户端中转下载超时 300 秒；tranapi 流式；nginx 关缓冲 |
| 下载票据泄露 | 24 小时、HMAC、只含我方 ID；日志脱敏 |
| tranapi 重启 | Token 重登；运行中任务按现有恢复继续查询并正确计费 |
| 旧客户端（v0.2.66）选光锥模型 | 显示滑杆，非档位面数得 `400` 字段级错误；发版后消失 |

## 6. 卡片与依赖

```
B7a 首个提交（类型/枚举/选项 schema） ──> B7b（管理面，基于 B7a 分支）
B7a（核心） ──┐
B7b ─────────┼─> B7 合并评审（Neon high）──> G4（真实上游联调 + 独立测试，DeepSeek 新会话）──> 部署 tranapi ──> 生产配置 ──> 发版 Lumina-E
L6 ──────────┘
```

B7a 与 L6 并行。B7b 在 B7a 首个提交推送后开始（只有 `db/types.ts`、`adminSchemas.ts` 由 B7a 拥有，B7b 不改这两个文件）。

## 7. 部署与发版

- tranapi：部署前备份数据库；`deploy/deploy.sh`；nginx `nginx -t` 后 reload；公网冒烟：伪造票据 → 404，访问日志中票据已脱敏。
- 生产配置：用户在后台建供应商、Key、模型、成本价（lead 给出逐项值）。
- Lumina-E：`npm run release`（patch），GitHub Actions 构建安装包。

## 8. 评审吸收（PR-GZ，Neon high）

1. 写死 `tokenhub_relay` 的 7 处 → §3.1 `isRelayAdapter`；光锥只能 bearer + model3d，全路径校验。
2. `key_hint` 泄露密码末 4 位、长度规则冲突 → §3.1。
3. 票据进访问日志、取消态矛盾、缓存无法存绝对 URL、边界漏验 → §4.1 `app.ts`、仅 `succeeded`、响应时现签、票据畸形一律 `null`。
4. Token 竞态、查询瞬断判失败、计费写死、重启 → §4.1 `guangzhuiAuth`、查询容错、`usageService`。
5. `managedModelMapping` 丢字段、切模型用旧 options → §4.2。
6. 白名单、`outputs` 形状、OBJ、302 → §2、§4.1。
