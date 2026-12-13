# 进度与遗留

## 进行中

- **3D 模型与组件拆分节点 — 已发布 v0.2.65（GitHub Release：macOS universal dmg + Windows x64 安装包，run 47463939052），tranapi 已部署东京（2026-12-05）**：L3-1/L3-1b/L3-2/L3-3/L3-4/L3-5 全部合入；tranapi B3a/B3b/B3-ui/B3c 已部署（部署前备份 `/srv/tranapi/backups/pre-3d-relay-20261205.db`，nginx 对 `POST /api/v1/client/relay-jobs` 放宽 48m 已生效，公网冒烟：10MB 提交 401、其他接口 413、迁移 0003 生效）。真实上游联调 G3a/G3b 通过（文生、单图纹理、非对称多视图证明视角被使用、两条拆分路径、OBJ、白标 0 命中、计费），合计约 247 积分。
  - 用户已开通多媒体工具后付费与拆分额度；G3c 实测发现抠图查询路径错误（B3d 修复，tranapi `54a7fc4` 已部署），G3d 真实抠图 2 次通过、拆分部件 zip 复验通过；3D 联调累计约 297 积分。
  - 生产配置已完成（用户，2026-12-05：供应商 relay-3d，模型 studio-3d / studio-parts / studio-cutout）；lead 从 VPS 用临时账号 `smoke-3d`（已停用）经公网真实提交文生 3D 白模：202 → succeeded 291s，产物 glb/fbx/preview，用量 1 条 1 单位，近 10 分钟服务日志 6 禁词 0 命中。3D 功能上线完成。
  - 探针分支 `probe/G3-real-upstream`（两仓）保留供补跑。
- 待用户收尾：
  - Windows / macOS 安装包人工核对（Actions run `46109710345`：F12 禁用、登录与强制改密界面、画布生图、Agent 对话、停用后 60s 缓存到期踢回登录页）。
  - 安全收尾：将 `mailwmj/Lumina-E` 改回 private；离线备份 `/etc/tranapi/env` 主密钥并修改超管密码；决定是否保留/清理 `card/G-e2e` 分支（`c0e9bd8`）。

## 最近完成

- **L10–L12 用户反馈修复（v0.2.74 已发布，2026-12-13）**。见 [任务卡](../plans/2026-12-13-l10-l12-fixes.md) 和 [构建记录](https://github.com/mailwmj/Lumina-E/actions/runs/49123243158)。合并 L10 `15923fc`、L11 `6316c0c`、L12 `a1bac51`。内置 Agent 生图前确认，合并同一步重复提问，修复取消生图后回答问题不续跑。前端 1183 项、Rust 196 项、Canvas Agent 17 项测试通过，白标扫描 0 命中。公网清单为 0.2.74，两个更新包均已用 v0.2.73 内置公钥验证签名与版本。
  - 旧图首次放大时按需读取文件头，保留 32MP 升档预算。Linux WebKit 模拟本地图片尺寸接口，同屏四张 2048² 邻图时，焦点图放大到 1476 物理像素，修复前仍为 1024，修复后为 2048。Chromium 三轮全局 60 图渲染进程内存中位数 316 MiB，平移解码中位数 1.9 ms，无平移长任务。初次载入最长任务 104 / 108 / 198 ms。两种引擎同屏三图均显示 2048 档，放大 5 倍保持顶档。
  - 图片、视频、分镜的 @ 引用改为按实际输入触发，WebKit 19 项通过。组合输入使用模拟事件，macOS 实体中文输入法、触控板与原项目仍待真机验证。
- **G2 自动更新（v0.2.73 已发布：Actions run 49111701081 由 tag 推送触发，macOS universal dmg + Windows x64 安装包 + 更新包/签名/latest.json；已 `release:publish-update` 到 VPS，公网清单 0.2.73、两包 HEAD 200 且长度一致；签名 key id 与内置公钥一致）**：方案 `docs/plans/2026-12-13-auto-update.md`。G2a `9b3e53a`、G2b `f5248a3`、tranapi G2c 已上线。DMG 文件名断言与 action-gh-release v2 首次运行通过。待办：从 v0.2.73 到 v0.2.74 的 Windows / Apple Silicon / Intel 真机升级验收（Windows 重点看 canvas-agent 不阻塞 NSIS 覆盖）。私钥备份：私有仓库 `mailwmj/lumina-e-signing-backup`。
- **G-1c 透明背景（客户端）**：目录 `image.options.supports_transparent_background`（缺省关闭）配合路由 `request_profile.background`（缺省/`omit` 不发）；关闭不改上游请求，PNG alpha 保留至缩略预览与显示档。Gemini 对每张参考图发 `BASE_IMAGE`，多参考图只验请求形状、未在真实上游验证。
- **画布图片多档分辨率 L9（2026-12-12，已随 v0.2.73 发布）** → 方案 `docs/plans/2026-12-12-canvas-image-tiers.md`。L9a（pi DeepSeek）Rust 生成 512/1024/2048 档（`image_display_tiers.rs`），后台补齐写 `displayTiers`；L9b（Neon）按屏幕所需像素选档 + 32MP 解码预算分配，替换「最多 1 张原图 / 可见比例 25%」；L9c（pi DeepSeek）PASS：全局 60 张 RSS 313 MiB（旧路径 919）、同屏 3 张 3/3 为 2048 档、zoom 5 溢出视口仍顶档，L7 缩放 / L8 平移不退化；WebKit 未测（本机缺库）。
- **画布平移提速 L8（v0.2.70 已发布：Actions run 48207967229 由 tag 推送触发，macOS universal dmg + Windows x64 安装包）** → 合并 `d8ec59f`（`card/L8b-canvas-pan-perf`，含 L8a bench 与 PAN 场景）：网格层预乘透明度并去掉冗余层叠上下文（`.react-flow__renderer` `z-index:auto`）、纯平移松手不再重设网格样式、`pane.dragging` 期间禁用句柄过渡；`src/` 非测试改动 28 行，方案与验收数据见 `docs/plans/2026-12-08-canvas-pan-perf.md`。L8c 独立复测结论 **BLOCK**（WebKit F1 选中态 p50 36→29ms 未达 22ms、掉帧 240→240 未达 ≤120；p95 139→38ms 达标；Chromium zoom in-settle +0.2ms 越 +10% 但不可感），外观 0 像素差、行为全一致，用户决定按「现在就发版」发布并把未达标项转下方建议。
- **画布缩放与拖拽提速 L7（v0.2.69 已发布：Actions run 48021903641 由 tag 推送触发，macOS universal dmg + Windows x64 安装包）** → 合并 `0ff7c33`（`card/L7b-canvas-zoom-perf`，含 L7a bench）：网格独立合成层、交互中暂停连线动画与 `will-change`、> 48 节点才虚拟化、节点变更单次遍历。用户以 12-07 分支测试包手感验收缩放通过；L7c 独立验收结论未入档。合并时为守行数基线抽出 `src/stores/canvasNodeChanges.ts`，阈值移入 `canvasNodeSelectors.ts`。
- **节点工具条瘦身（v0.2.68 已发布：Actions run 48017562372 由 tag 推送触发，macOS universal dmg + Windows x64 安装包）** → `af91de8`：拖动任意节点时隐藏单选/多选工具条、松手 120ms 淡入；最多外露 3 个操作，其余进分组「更多」菜单（优先级与分组在 `nodeToolbarConfig.ts`）；工具条 48→40px；加载时清除残留 `dragging`。lead 实现，pi DeepSeek 独立审核并补 33 个测试。
- **指令文本 → 检查 + 消融裁剪（2026-12-07）** → 新增 `npm run verify`、CI `ci.yml`、`scripts/conventions.test.mjs`、eslint 分层/图标/语言分支规则、i18n 一致性测试；按消融删除 SPEC/ARCHITECTURE/DESIGN/CONTEXT/external-agent-mcp（见 decisions.md 同日条目）。
- **光锥 3D 作为第二个 3D 上游（L6 + tranapi B7，v0.2.67 已发布：Actions run 47681090235 手动触发，macOS universal dmg + Windows x64 安装包）** → 方案 `docs/plans/2026-12-06-guangzhui-3d.md`（已交付后删除，见 git `8fd48e9`）、卡片 `docs/plans/2026-12-06-guangzhui-3d-cards.md`（已交付后删除，见 git `8fd48e9`）。L6（`f737f2d`）：目录 `face_count.choices` 显示面数档位、`extra_params` 按模型隐藏参数、切模型按新模型归一化、中转下载超时 300s；lead 看 diff 与截图通过（用户约定不做代码评审）。tranapi B7 已部署东京（见 tranapi tracker）；生产模型 `studio-3d-lite`。G4 真实联调（新 DeepSeek 会话）+ lead 补测：单图 textured GLB、三视图 Geometry FBX 成功，STL/USDZ 上游固定失败 → 光锥只开放 GLB/FBX；白标 0 命中；计费 = 成功次数 × 80。光锥实际为混元 3.1 个人账号池（已告知用户）。
- **L3-6 去除背景改为原地替换**（用户决定，v0.2.66，Actions run 47494537573 手动触发）→ 图片节点与 3D 视图条去背景直接换图、不建节点不改连线、一步撤销；分镜等来源的视角不提供入口；Sol 评审两轮。
- **文档体系重组** → 删除分叉前历史/过期文档，建立 `docs/SPEC.md`、`docs/ARCHITECTURE.md`、`docs/DEVELOPMENT.md`、`docs/DESIGN.md`，精简 `AGENTS.md` 并对齐 `DISPATCH.md`、`issue-tracker.md`（指向 `mailwmj/Lumina-E`）与 `decisions.md`。
- **v0.2.64 按密钥图片用量上报** → `ab24747` / `d61576e` 新增本地 `managed_usage_outbox` 队列并发布 `v0.2.64`。
- **G 联调验收 + 路由 TTL 缩短** → Sol 报告 `worktrees/Lumina-E/G/.reports/G.md`（11 项中 8 PASS / 2 BLOCKED / 1 FAIL）；用户决策将服务端 `ttl_seconds` 由 `900 → 60` 秒（`tranapi` `0c2dde5`），Actions run `46109710345` 构建并通过白标扫描。
- **L1–L6b 企业托管一期主干** → 会话层与加密文件持久化（`4acd890` / `9e3c50e`）、图片路由与前端适配（`2cb2664`）、文本/Agent 流式转发与前端接入（`6ab656d` / `4c86797`）、加固与白标清理（`560f897` / `1e07d03`）；`tranapi` 核心/后台/部署上线（`9614abf` / `5e28776` / `4c0fb39`）。

## 携带的建议（下一张碰到同区域的卡处理）

- G2b 建议（DeepSeek 评审 `834ae75`，未纳入修复轮）：`updater.rs:146-152` 并发 download 的第二调用方在首个下载失败后仍得 `Ok(())`，目前靠前端 `actionPending` 兜住；`updater.rs:112-116` 清单返回 None 会丢弃已下载字节（回滚 `latest.json` 时需重下）；`AppUpdateNotice.tsx:60` 主按钮文案三元嵌套可改映射表。
- G2a 建议（DeepSeek 评审 `b785fa6`）：`build.yml` macOS DMG 名改为硬编码断言 `Lumina_${V}_universal.dmg`，首次 tag run 确认；`action-gh-release` v1→v2 首次 run 观察；新测试临时目录建在仓库根（`publishUpdate.test.mjs:38`、`updateManifest.test.mjs:48`），应改 `os.tmpdir()`；`versionFromTag` 拒绝预发布 tag，将来发预发布需同步；`latest.json` notes 只取 `docs/releases/<tag>.md`，与 dispatch `release_notes` 可能分叉。
> 服务端控制面 `tranapi` 的待办与建议已独立维护于关联仓库 `../tranapi/docs/agents/tracker.md`；涉及接口契约或跨端联调时须双向核对。

### Lumina-E
- G-1c 遗留：画像的已知键若为错误 JSON 类型，现有 `ImageRequestProfile::from_route_value` 会整包回到默认值；本卡不改。上线时控制面应校验画像类型并成对配置能力与 background。
- G-1c 遗留：`supports_transparent_background` 下发 `null` 或字符串时，该模型 options 反序列化失败，整份 runtime-config 不提交（与 options 其它字段同类）；依赖 tranapi `z.boolean().optional()` 校验，tranapi 侧卡需加验收。
- L9 建议（L9c 评审，均无当前触发路径）：回退梯只看 `previewImageUrl` 是否存在，若将来有路径只改 `imageUrl` 会显示旧预览；预解码失败无重试、停在上一档；预算只约束升档，最低档不计上限（需注释写明）；Rust 复用 <1024 的预览仍标 `edge=1024`，应改为实际长边；透明图三档全 PNG 且档位文件无回收（并入 `prune_unreferenced_images` 扩展待办）；`mockCanvasIpc` 返回空档位，mock 环境走不到新路径；测试缺口：Rust 顶档走参考图策略分支、错误串白标断言。
- L8 建议（验收 BLOCK 后仍发布，遗留）：网格层仍是 WebKit 平移的最大单项（∼10.5ms），继续压缩只能「平移期间不重绘点阵」（单瓦片位图/纯色）或复用已光栅化的整层，都会改动静止外观，需单开卡片 + 用户决策；掉帧与 p50 判据在 1600×1000@DPR2 下互斥（p50 >20ms 必然 240/240 全帧计掉），后续卡片的判据改按 >33ms 帧数或写明 p50 <20ms；Chromium zoom in-settle 的 +0.2ms 需用 `--probe grid-no-opacity` 在 after 上复测，确认是否由「网格层不再有合成透明度」引起，确认后可接受或只让缩放期间保留 opacity；P4（平移中隐藏工具条）与「拖连线平移改单次手势」仍按 L8a 结论不做。
- L6 建议：档位标签（50K/1M/1.5M）为数字标签未走 i18n；旧客户端（≤ v0.2.66）选光锥模型仍显示滑杆，非档位面数由服务端 400 拒绝（升级后消失）。
- `pre-existing`：Agent 输出部分内容后遇 `rate_limited`，界面提示正确但 logger 无记录（L5 第二轮探针）。
- L2 V5（非阻塞）：最后一次状态检查后取消，仍可能落盘一次随即删除，状态保持 `cancelled`。
- L3-1 建议（R-L3-1，eba0ed9）：`commands/relay.rs:528,569` rename 与 commit 之间崩溃留孤儿 batch 目录，启动时清理；`relay/files.rs:34` 解码前加 `image::Limits`；`relay/files.rs:93` 导出本地 IO 失败映射成「下载失败」文案，应区分；`relay.rs:489` cancel 可复用 `job_poll_lock`；`lib.rs:51` 全局关闭 reqwest/hyper 日志应写入文档；relay 属性测试形态缺失（点名用例已覆盖）。pre-existing：`commands/image.rs:640-665` 跨域下载无限制跟随重定向。
- L3-2 建议（R-L3-2，6ec8610）：`Model3DGenNode.tsx:88` 缺 `faceCount` 字段的记录挂载时写成固定 25000（目前无发布数据，仅防御）；参数默认值、错误映射、粘贴清理有重复可合并；L3-2 已带入的去背景逻辑（`slotTransparency`/`onRemoveAllBackgrounds` 等）由 L3-4 接上生产调用方或删除。
- L3-3 建议：截图保存期间在查看器内双击会冒泡换会话、本次不回填（下次打开自愈）；主代码 1241 行略超 1200。
- L3-4 建议：视图格缩略图只限宽，竖图长边可达 896px；同图解码中改名会重复解码；批量中切项目后回来续查不改接；96px 采样可能漏判稀疏透明；确认框打开时目录模型被移除确认框残留；分镜节点无去背景入口。
- L3-6 建议（R-L3-6 第二轮，c331aba）：混合批量若可处理视角全部提交失败，漏显示跳过分镜来源的提示（`Model3DGenNode.tsx:234`）；删除 3D 节点会清掉仍存在的失败源图错误（`imageMattingRun.ts:147`）；批量唯一源图被删后 3D 按钮锁到旧请求结束（`:151,628`）；删除再撤销后批量汇总仍显示旧错（`:651`）；节点订阅可先筛跟踪节点减少拖拽开销（`:134`）；A→B→A 回切后旧任务仍写回同节点同图；Alt 拖拽期间完成会并入复制的历史批；仅测试使用的 `rewireModel3dViewEdges` 可清理。
- 去除背景原地替换后原图文件留盘：`prune_unreferenced_images` 只扫全局 `images/`，项目 `uploads/`、`outputs/images/` 未回收；需另卡扩展回收（同时覆盖 3D 输出）。
- L3-5 建议：重试等待中结果节点改连后，错误回包仍覆盖结果（`model3dSplitRun.ts:296`）；白模格式回落取 GLB 而非目录首个非 OBJ 格式（`model3dGenerationRun.ts:139`）。
- L1b 建议：同 epoch 刷新与 `login`/`change_password` 写文件的极端调度用旧快照覆盖（持 `file_lock` 读最新会话或加轮换序号）；Windows 杀软锁文件时 rename 短退避重试；迟到 401 日志准确反映文件是否已删。
- 登出与刷新竞态：刷新已在服务端轮换、回包未到时登出，服务端旧会话 30 天后过期；可选改进为登出走 `refresh_gate` 等待在途刷新完成后再撤销（L1 第二轮探针）。
- 发版流程：v0.2.65 推送 tag 后 `Build Lumina` 未被 tag push 触发（近几次发版均为手动），需 `gh workflow run build.yml --ref vX.Y.Z -f release_tag=vX.Y.Z -f release_notes="$(cat docs/releases/vX.Y.Z.md)"` 补触发；原因未查（2026-12-05）。v0.2.68/v0.2.69/v0.2.70 三次 tag 推送均自动触发，问题未复现（2026-12-09 复核）。
- 遗留命名检查：`en.json` 中 `autoVideo`/`sd2VideoGen` 仅用于二期预留节点，暂不影响一期；待建立一键 `verify` 桌面端冒烟脚本（`npm run lint` / `npm run verify` 已于 2026-12-07 补齐）。
