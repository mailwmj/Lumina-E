# AGENTS.md

Lumina-E：企业托管版桌面 AI 视觉创作工作台（Tauri 2 + Rust + SQLite WAL / React + Zustand + `@xyflow/react`）。控制面 `tranapi` 是独立仓库（本地 `../tranapi`），接口契约以 `../tranapi/docs/contract.md`、`../tranapi/docs/model-profiles.md` 为准，改契约须两边同步。

## 验证

- 前端：`npm run verify`（tsc + eslint + vitest，含 `scripts/conventions.test.mjs` 与 i18n 键检查）。检查报错信息即规则说明；`eslint.config.js` 与 `scripts/conventions-baseline.json` 里的遗留名单只减不增。
- Rust：`cd src-tauri && cargo test`，环境变量 `CARGO_TARGET_DIR=/home/mir/.cache/lumina-e-target CARGO_BUILD_JOBS=6`（并发 worktree 共用，锁排队属正常）。
- `canvas-agent/`：`npm run canvas-agent:test`。前端产物：`npx vite build && npm run check:white-label -- dist`（必须 0 命中）。
- 不运行 `npm run dev` / `tauri dev`，除非任务要求（端口 1420/1421 同时只允许一个会话）。

## 检查覆盖不到的规则

1. **白标**：上游 `base_url`、Key、供应商名、真实模型 ID、上游原始报错只在 Rust 内存流转，不得进入 WebView（JS 状态、`localStorage`、DOM、Console）、SQLite/WAL、日志、项目文件、导出图元数据与文件名。测试用 `test-key-SENTINEL-<随机>`、`upstream.invalid` 做哨兵并断言其不出现。
2. **非破坏输出**：生成、裁剪、标注、分镜切割与合并产出新节点并连线溯源，不覆盖原节点；唯一例外是「去除背景」原地替换图片（一步可撤销）。
3. **单一真相源**：节点类型、菜单、连线与 Agent 权限只在 `src/features/canvas/domain/nodeRegistry.ts` 声明，UI 用其函数推导；节点控制条与工具条复用 `nodeControlStyles.ts`、`nodeToolbarConfig.ts`。
4. **测试隔离**：自动化测试不得读写真实 `app_data_dir`（`projects.db`、`session.bin`、`lumina.log`），不得占用 `canvas-agent` 默认端口 `17372`。
5. **决策**：不静默违背 [docs/adr/](docs/adr/) 与 [docs/agents/decisions.md](docs/agents/decisions.md)；领域术语用 [CONTEXT.md](CONTEXT.md)。行为变化时同步更新对应文档，保留无关注释。

## 发布

「推送更新」：写 `docs/releases/vX.Y.Z.md`（只含 `## 新增` / `## 优化` / `## 修复` 与列表项，release 脚本会校验），再 `npm run release -- patch --notes-file docs/releases/vX.Y.Z.md`（用户指定 minor/major/版本号则替换 `patch`）。安装包由 GitHub Actions `build.yml` 构建；tag 推送未触发时用 `gh workflow run build.yml --ref vX.Y.Z -f release_tag=vX.Y.Z -f release_notes="$(cat docs/releases/vX.Y.Z.md)"`。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/SPEC.md](docs/SPEC.md) | 产品范围、隐藏边界、主旅程、验收 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 代码地图、数据流不变量、扩展流程 |
| [docs/DESIGN.md](docs/DESIGN.md) | 视觉与交互判断规则 |
| [CONTEXT.md](CONTEXT.md)、[docs/adr/](docs/adr/) | 领域术语、架构决策 |
| [docs/agents/external-agent-mcp.md](docs/agents/external-agent-mcp.md) | 外部 MCP 桥接协议与安全约束 |
| [docs/agents/](docs/agents/) | Lead 用：派工 `DISPATCH.md`、进度 `tracker.md`、决策 `decisions.md`、教训 `lesson.md`、卡片条款 `card-clauses.md` |

任务卡的范围、验收和停止条件优先于本文件；完成整张卡再回复，按卡片 `[交付]` 报告。
