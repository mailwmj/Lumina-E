# 进度与遗留

## 进行中

- **3D 模型与组件拆分节点**（方案 `docs/plans/2026-12-04-3d-model-nodes.md` v2）：S0 上游实测完成（`card/S0-3d-spike` `57869e6`，累计 255 积分）；P3D 高保真节点 Demo 完成（`card/P3D-node-demo` `79808b0`，截图在 `prototypes/model3d/screenshots/`），待用户评审交互 → 计划评审 → 派工（后端 Sol、前端 Neon、测试与杂项 deepseek）。
- 待用户收尾：
  - Windows / macOS 安装包人工核对（Actions run `46109710345`：F12 禁用、登录与强制改密界面、画布生图、Agent 对话、停用后 60s 缓存到期踢回登录页）。
  - 安全收尾：将 `mailwmj/Lumina-E` 改回 private；离线备份 `/etc/tranapi/env` 主密钥并修改超管密码；决定是否保留/清理 `card/G-e2e` 分支（`c0e9bd8`）。

## 最近完成

- **文档体系重组** → 删除分叉前历史/过期文档，建立 `docs/SPEC.md`、`docs/ARCHITECTURE.md`、`docs/DEVELOPMENT.md`、`docs/DESIGN.md`，精简 `AGENTS.md` 并对齐 `DISPATCH.md`、`issue-tracker.md`（指向 `mailwmj/Lumina-E`）与 `decisions.md`。
- **v0.2.64 按密钥图片用量上报** → `ab24747` / `d61576e` 新增本地 `managed_usage_outbox` 队列并发布 `v0.2.64`。
- **G 联调验收 + 路由 TTL 缩短** → Sol 报告 `worktrees/Lumina-E/G/.reports/G.md`（11 项中 8 PASS / 2 BLOCKED / 1 FAIL）；用户决策将服务端 `ttl_seconds` 由 `900 → 60` 秒（`tranapi` `0c2dde5`），Actions run `46109710345` 构建并通过白标扫描。
- **L1–L6b 企业托管一期主干** → 会话层与加密文件持久化（`4acd890` / `9e3c50e`）、图片路由与前端适配（`2cb2664`）、文本/Agent 流式转发与前端接入（`6ab656d` / `4c86797`）、加固与白标清理（`560f897` / `1e07d03`）；`tranapi` 核心/后台/部署上线（`9614abf` / `5e28776` / `4c0fb39`）。

## 携带的建议（下一张碰到同区域的卡处理）

> 服务端控制面 `tranapi` 的待办与建议已独立维护于关联仓库 `../tranapi/docs/agents/tracker.md`；涉及接口契约或跨端联调时须双向核对。

### Lumina-E
- `pre-existing`：Agent 输出部分内容后遇 `rate_limited`，界面提示正确但 logger 无记录（L5 第二轮探针）。
- L2 V5（非阻塞）：最后一次状态检查后取消，仍可能落盘一次随即删除，状态保持 `cancelled`。
- L1b 建议：同 epoch 刷新与 `login`/`change_password` 写文件的极端调度用旧快照覆盖（持 `file_lock` 读最新会话或加轮换序号）；Windows 杀软锁文件时 rename 短退避重试；迟到 401 日志准确反映文件是否已删。
- 登出与刷新竞态：刷新已在服务端轮换、回包未到时登出，服务端旧会话 30 天后过期；可选改进为登出走 `refresh_gate` 等待在途刷新完成后再撤销（L1 第二轮探针）。
- 遗留命名检查：`en.json` 中 `autoVideo`/`sd2VideoGen` 仅用于二期预留节点，暂不影响一期；待建立一键 `verify` 桌面端冒烟脚本与 `npm run lint`（见 `docs/DEVELOPMENT.md`）。
