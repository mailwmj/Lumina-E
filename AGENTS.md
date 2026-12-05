# AGENTS.md

Lumina-E 企业托管版：基于 React + TypeScript + Zustand + `@xyflow/react` + TailwindCSS 与 Tauri 2 + Rust + SQLite（WAL）的桌面端 AI 视觉创作工作台；控制面为 `tranapi`（`https://luminae.wmj.lol`）。

## 文档索引

| 角色 | 路径 | 用途 |
|---|---|---|
| 产品规格（Spec） | [docs/SPEC.md](docs/SPEC.md) | 目标用户、一期范围与隐藏边界、核心主旅程、产品验收、未决问题 |
| 系统架构（Architecture） | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 代码地图、分层边界、托管/生图/Agent/持久化数据流、扩展规范 |
| 开发与验证（Development） | [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 环境与并发隔离、已验证命令、按变更验证范围、GitHub 构建与发版 |
| 设计与交互（Design） | [docs/DESIGN.md](docs/DESIGN.md) | 视觉 Token、组件/工具条/控制条规范、画布交互契约、i18n 规范 |
| 领域词表（Glossary） | [CONTEXT.md](CONTEXT.md) | 画布 Agent、文本工作流、受控执行统一术语 |
| 决策记录（Decisions） | [docs/agents/decisions.md](docs/agents/decisions.md) | 用户决策与单向门约束；架构 ADR 见 [docs/adr/](docs/adr/) |
| 进度与交接（Tracker） | [docs/agents/tracker.md](docs/agents/tracker.md) | 当前待办、最近完成与遗留建议（Lead 会话起点） |
| 派工配置（Dispatch） | [docs/agents/DISPATCH.md](docs/agents/DISPATCH.md) | 先问清单、机器边界、并发隔离、模型路由、阻塞项、卡片约定 |
| 项目教训（Lessons） | [docs/agents/lesson.md](docs/agents/lesson.md) | 从 diff 可识别触发条件的项目级风险与必查项 |
| 卡片公共条款 | [docs/agents/card-clauses.md](docs/agents/card-clauses.md) | 每张任务卡末尾必附条款 |
| Issue 与标签约定 | [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md) | GitHub 仓库 `mailwmj/Lumina-E` 操作约定与 [triage-labels.md](docs/agents/triage-labels.md) |
| 控制面与 MCP 手册 | [docs/admin-guide.md](docs/admin-guide.md)、[docs/agents/external-agent-mcp.md](docs/agents/external-agent-mcp.md) | 管理后台配置步骤、外部 MCP 桥接协议与安全约束 |
| 控制面跨仓关联（`tranapi`） | `mailwmj/tranapi`（本地同级 `../tranapi`） | 独立维护的控制面服务仓库；接口契约以 `../tranapi/docs/contract.md` 与 `../tranapi/docs/model-profiles.md` 为准 |

## 全局红线与通用规范

1. **白标隔离红线**：上游 `base_url`、`api_key`、供应商名、真实模型 ID 与上游原始报错只在 Rust 内存流转；严禁进入 WebView（JS 状态、`localStorage`、DOM、Console）、SQLite/WAL、日志、项目文件、导出图片元数据与文件名或构建产物（`npm run check:white-label -- dist` 必须 0 命中）。
2. **分层与非破坏性输出**：遵循 `UI -> Store -> Application -> Infrastructure/Commands -> Rust -> Persistence` 单向依赖；图片生成、裁剪、标注、分镜切割与合并始终产出新结果节点，不覆盖原节点；唯一例外是「去除背景」：原地替换该节点图片（可撤销），见 [decisions.md](docs/agents/decisions.md) 2026-12-05 条目。
3. **单一真相源**：节点定义、菜单展示、连线能力与 Agent 权限统一由 [nodeRegistry.ts](src/features/canvas/domain/nodeRegistry.ts) 声明；控制条与工具条复用 [nodeControlStyles.ts](src/features/canvas/ui/nodeControlStyles.ts) 与 [nodeToolbarConfig.ts](src/features/canvas/ui/nodeToolbarConfig.ts)；关闭守卫仅由 [src/App.tsx](src/App.tsx) 注册。
4. **领域术语与 ADR**：遵循 [docs/agents/domain.md](docs/agents/domain.md) 与 [CONTEXT.md](CONTEXT.md)；不得静默违背 [docs/adr/](docs/adr/) 已定决策。
5. **文档完整性**：保留与改动无关的既有注释与 docstring；只记录已核验事实，行为或规范变化同步更新对应角色文档。
6. **发布口令（「推送更新」）**：默认基于上一个 release/tag 自动递增 patch 版本号，在 `docs/releases/vx.y.z.md` 生成精简更新日志（只保留 `## 新增`、`## 优化`、`## 修复` 等二级标题与列表项，不写 `# vx.y.z` 标题、范围说明与完整提交列表），执行 `npm run release` 完成同步、提交、annotated tag 与推送以触发 GitHub Actions 构建；若用户指定 minor/major 或自定义说明则按要求覆盖。

## 任务卡

Lead 以任务卡派工，派工配置在 [docs/agents/DISPATCH.md](docs/agents/DISPATCH.md)，项目教训在 [docs/agents/lesson.md](docs/agents/lesson.md)，用户决策在 [docs/agents/decisions.md](docs/agents/decisions.md)，公共条款在 [docs/agents/card-clauses.md](docs/agents/card-clauses.md)。卡片的范围、验收和停止条件优先于本文件的一般约定。完成整张卡再回复；最后回复和报告按卡片 `[交付]` 执行。
