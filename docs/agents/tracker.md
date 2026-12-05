# 进度与遗留

## 进行中

- **3D 模型与组件拆分节点**（方案 `docs/plans/2026-12-04-3d-model-nodes.md`、卡片 `docs/plans/2026-12-05-3d-cards.md`）：S0 实测（累计 290 积分）、P3D Demo、PR3 两轮计划评审完成；已合入 main：L3-1 Rust 中转命令（56581d9）、L3-1b runtime-config 3D options 按模型容错（c425667）、L3-2 3D 模型/结果节点（bd708f9，Sol 三轮评审）、L3-3 查看器与下载（0c44f47）、L3-4 去除背景（7bc63d4；目录无 image_matting 模型时全部入口隐藏）；tranapi B3a/B3b/B3-ui 已合入 tranapi main（未部署）。进行中：L3-5 组件拆分；G3a 真实上游后端链路已通过（d943224 探针分支），G3 全链路待 L3-5。2026-12-05 agy 额度用尽，评审与前端按用户规则改由 deepseek 兜底。待用户：TokenHub 控制台开通「多媒体工具」后付费（抠图 402 `401007`），G3 前完成。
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
- L3-1 建议（R-L3-1，eba0ed9）：`commands/relay.rs:528,569` rename 与 commit 之间崩溃留孤儿 batch 目录，启动时清理；`relay/files.rs:34` 解码前加 `image::Limits`；`relay/files.rs:93` 导出本地 IO 失败映射成「下载失败」文案，应区分；`relay.rs:489` cancel 可复用 `job_poll_lock`；`lib.rs:51` 全局关闭 reqwest/hyper 日志应写入文档；relay 属性测试形态缺失（点名用例已覆盖）。pre-existing：`commands/image.rs:640-665` 跨域下载无限制跟随重定向。
- L3-2 建议（R-L3-2，6ec8610）：`Model3DGenNode.tsx:88` 缺 `faceCount` 字段的记录挂载时写成固定 25000（目前无发布数据，仅防御）；参数默认值、错误映射、粘贴清理有重复可合并；L3-2 已带入的去背景逻辑（`slotTransparency`/`onRemoveAllBackgrounds` 等）由 L3-4 接上生产调用方或删除。
- L3-3 建议：截图保存期间在查看器内双击会冒泡换会话、本次不回填（下次打开自愈）；主代码 1241 行略超 1200。
- L3-4 建议：视图格缩略图只限宽，竖图长边可达 896px；同图解码中改名会重复解码；批量中切项目后回来续查不改接；96px 采样可能漏判稀疏透明；确认框打开时目录模型被移除确认框残留；分镜节点无去背景入口。
- L1b 建议：同 epoch 刷新与 `login`/`change_password` 写文件的极端调度用旧快照覆盖（持 `file_lock` 读最新会话或加轮换序号）；Windows 杀软锁文件时 rename 短退避重试；迟到 401 日志准确反映文件是否已删。
- 登出与刷新竞态：刷新已在服务端轮换、回包未到时登出，服务端旧会话 30 天后过期；可选改进为登出走 `refresh_gate` 等待在途刷新完成后再撤销（L1 第二轮探针）。
- 遗留命名检查：`en.json` 中 `autoVideo`/`sd2VideoGen` 仅用于二期预留节点，暂不影响一期；待建立一键 `verify` 桌面端冒烟脚本与 `npm run lint`（见 `docs/DEVELOPMENT.md`）。
