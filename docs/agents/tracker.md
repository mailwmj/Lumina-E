# 进度与遗留

## 进行中

- 待用户收尾：
  - Windows / macOS 安装包人工核对（Actions run `46109710345`：F12 禁用、登录与强制改密界面、画布生图、Agent 对话、停用后 60s 缓存到期踢回登录页）。
  - 安全收尾：将 `mailwmj/Lumina-E` 改回 private；离线备份 `/etc/tranapi/env` 主密钥并修改超管密码；决定是否保留/清理 `card/G-e2e` 分支（`c0e9bd8`）。

## 最近完成

- G 联调验收 + 路由 TTL 缩短 → Sol 报告 `worktrees/Lumina-E/G/.reports/G.md`（11 项中 8 PASS / 2 BLOCKED[真实 502 未触发、Windows NSIS 本机无解包工具，均已有单测/CI 扫描覆盖] / 1 FAIL[停用后热缓存期内仍可用]）；用户决策改短服务端 `ttl_seconds`（`900 → 60` 秒），`tranapi` `main` `0c2dde5` 已部署上线（31 测试全绿、healthz 200），无需重打客户端安装包；Actions run `46109710345` 双端产物已构建并通过常规白标扫描。

- L6b 前端清理与文档 → `1e07d03`（Carbon APPROVE c948a10，小修 3374f81 lead 核对；合并后 tsc、vitest 737、build、白标扫描 0、生产 npm audit 0、cargo check 0 warning、cargo test 151 全绿）。

- L6a 加固 → `560f897`（Carbon APPROVE 87f9f00，小修 1776ebf lead 核对）。
- L5 前端文本/Agent → `4c86797`（Carbon APPROVE 2372d38 + 增量 APPROVE 775e203；Sol BLOCK 2372d38 → BLOCK 775e203 → 3ff113e lead 核对；合并后 tsc、vitest 736、build、白标扫描、cargo test 151 全绿）。

- L4 文本+Agent 流 → Lumina-E `main` `6ab656d`（合并后 tsc、vitest 713、cargo test 159 全绿；流式内容脱敏按决策取消）。

- L2 图片路由 + L3a 前端图片 → Lumina-E `main` `2cb2664`（合并后 tsc、vitest 713、cargo test 146 全绿）。

- B3 部署 → `https://luminae.wmj.lol` 上线；tranapi `main` `4c0fb39`（lead 复核 healthz/admin 头/301/其它站点状态不变）。证书用 webroot（服务器 certbot 无 nginx 插件）。待用户：备份主密钥、创建超管。

- L1b 会话文件持久化 → Lumina-E `main` `9e3c50e`（Carbon APPROVE、Sol 探针 13 项通过，均 fad7ea1；Sol 唯一阻塞为卡片未列 lib.rs 启动接入，lead 改判）。

- L1 会话层 → Lumina-E `main` `4acd890`（Carbon APPROVE 494891e；Sol 探针 494891e BLOCK→d9d4a50 第二轮 7/7 修复、1 个回归→cad25e8 lead 用探针复跑 8/8；合并后 tsc、vitest 713、cargo test 148 全绿）。

- B1.2 依赖安全升级 → tranapi `main` `16a6228`（Carbon APPROVE 3d765d2；npm audit 0）。

- B2 管理后台 → tranapi `main` `5e28776`（Carbon APPROVE 3985f62；小修 699ab14 lead 核对；合并后 build/typecheck/29 测试全绿）。

- B1.1 加固 → tranapi `main` `6e65288`（Carbon APPROVE d14d936）。

- S1 协议冒烟 → tranapi `main` `46cdba4`（报告 `spikes/protocol-report.md`；测试 Key 无文本模型，SSE 样例缺，L4 用 OpenAI 规范自造样例；响应头 `x-zntcode-node` 不得转发/记录）。

- B1 tranapi 核心 → tranapi `main` `9614abf`（审 Carbon APPROVE、探针 Sol，均在 37be625）。

## 携带的建议（下一张碰到同区域的卡处理）

### tranapi
- `username` 先 `.max(64)` 再 `.trim().min(1)`（client.ts:24、adminSchemas.ts:77），避免空白包裹的短名进入 scrypt（B1.1 评审建议 2）。
- 补测：`PATCH /providers/:id`、`PATCH /models/:id` 危险键 400；`change-password` 超长 `current_password` 400（B1.1 评审建议 3）。
- revision 规范化对整数键的顺序与契约描述不一致（仅服务端内部、确定性不受影响）；如需严格一致，手写拼接或在契约注明（B1.1 评审建议 1）。

- 413 响应加 `Connection: close`；补 `/admin/assets/..%2f..%2fsrc/app.ts` 用例；`.refine` 改 v4 `{error}` 写法；后台批量建号接近 64 KB 时给 `payload_too_large` 中文提示（B1.2 评审建议）。

### Lumina-E
- pre-existing：Agent 输出部分内容后遇 `rate_limited`，界面提示正确但 logger 无记录（旧实现同样复现，L5 第二轮探针）。
- L6b：`z.config({ jitless: true })` 避免 zod@4 在严格 CSP 下触发 `securitypolicyviolation`（L6a 评审建议 4）。
- `cargo check` 4 个 unused import 警告（OpenOptions、Write、PathBuf、SystemTime）→ L6 清理。
- 前端 `npm ci` 报 23 个漏洞（1 low/13 moderate/9 high），未分生产/开发 → L6 查 `npm audit --omit=dev` 并处理生产依赖。
- L2 V5（非阻塞）：最后一次状态检查后取消，仍可能落盘一次随即删除，状态保持 cancelled。
- 模型自报底层模型名/厂商（内容层）无法在 Rust 过滤 → L5 在 `agentInstructions.ts` 加“不透露底层模型与供应商，自称 Lumina 助手”；G 卡实测问“你是什么模型”。
- L3a 建议：Agent 的 `ModelPickers.tsx:120` 分辨率下拉改读白标模型 `resolutions`，`AgentImageGrid.tsx:25-32` 重试错误码映射 → L5。
- L1b 建议：同 epoch 刷新与 login/change_password 写文件的极端调度用旧快照覆盖（持 file_lock 读最新会话或加轮换序号）；Windows 杀软锁文件时 rename 短退避重试；迟到 401 日志准确反映文件是否已删。
- 登出与刷新竞态：刷新已在服务端轮换、回包未到时登出，服务端旧会话不会被撤销（新 refresh 已被 epoch 丢弃、无人持有，30 天后过期）。可选改进：登出走 refresh gate 等待在途刷新完成后再撤销（L1 第二轮探针，lead 改判为建议）。
- 标题栏副标题 `AI Video Generation Workbench`（en.json:133 及 zh 对应键）与一期范围不符 → L3a 改。
- 图片节点比例选择器仍用全局选项，需在节点层用模型自身选项（L1 探针建议）→ L3a 验收已含。
