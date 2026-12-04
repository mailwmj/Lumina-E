# 开发与验证指南（Development）

## 1. 环境准备与依赖安装

- 运行时要求：Node.js 20+、Rust toolchain（stable）、Tauri 2 依赖；[paseo.json](../paseo.json) 已配置 worktree 初始化命令：

```bash
npm ci && npm ci --prefix canvas-agent
```

- 升级 `@tauri-apps/*` npm 包时必须同步升级对应 Rust crate 的 major.minor 版本，否则 `tauri build` 校验失败。

## 2. Worktree 并发与环境隔离

- **Rust 构建缓存**：并发 worktree 共用 `CARGO_TARGET_DIR=/home/mir/.cache/lumina-e-target` 与 `CARGO_BUILD_JOBS=6`（Cargo 文件锁会让并发编译排队，属正常现象）。
- **端口隔离**：
  - 前端开发服务与 Tauri dev（`npm run dev` / `npm run tauri dev`）固定使用端口 `1420` / `1421`（见 [tauri.conf.json](../src-tauri/tauri.conf.json)），同一时间仅允许一个开发会话运行。
  - `canvas-agent` 本机桥接默认端口为 `17372`（CSP 白名单配置）；自动化测试不得占用生产默认端口或污染本机配置。
- **数据库与用户数据隔离**：自动化测试严禁读写本机真实 `app_data_dir/projects.db`、`session.bin` 或真实 `lumina.log`，必须使用临时目录或内存替身。

## 3. 已验证命令

> 以下命令已于 2026-12-04 在干净 worktree 与本机 Rust 环境下实测通过（`vitest` 139 文件 / 737 用例，`canvas-agent:test` 17 用例，`cargo test` 153 用例，`check:white-label` 0 命中）。

| 用途 | 命令 | 适用范围 / 说明 |
|---|---|---|
| 前端类型检查 | `npx tsc --noEmit` | 每次前端改动必跑 |
| 前端单元测试 | `npx vitest run`（或指定 `<文件路径>`） | 前端逻辑/Store/UI 测试（若遇本机 `localhost` 解析异常可加 `TAURI_DEV_HOST=127.0.0.1`） |
| 外部 MCP Sidecar 测试 | `npm run canvas-agent:test` | 改动 `canvas-agent/` 时必跑 |
| 前端完整构建 | `npm run build` | 执行 `tsc && vite build` 生成 `dist/` |
| Rust 快速检查 | `cd src-tauri && cargo check` | 每次 Rust 改动必跑（配合 `CARGO_TARGET_DIR`） |
| Rust 单元测试 | `cd src-tauri && cargo test`（或指定 `<过滤词>`） | 改动 Rust 路由、会话、命令、用量或持久化时必跑 |
| 白标防回归扫描 | `npm run check:white-label -- dist` | 扫描 `dist/`（CI 同时扫描二进制与 sidecar），allowlist（[white-label-allowlist.json](../scripts/white-label-allowlist.json)）必须保持 0 命中 |
| 本地开发调试 | `npm run dev` / `npm run tauri dev` | 仅需联调界面时运行（任务卡默认禁跑，除非卡片明确要求；未纳入本轮自动化实测） |

## 4. 按变更类型的验证范围

- **纯文档调整**：核对所有内部文件链接与命令准确性，无需跑全套构建。
- **前端普通改动**：`npx tsc --noEmit` + 改动相关 `npx vitest run <files>`；收尾跑 `npm run build` 与 `npm run check:white-label -- dist`。
- **Rust / 托管路由 / 持久化改动**：`cargo check` + `cargo test`（含哨兵脱敏与并发竞态测试）+ 影响的前端命令校验测试 + `npm run check:white-label -- dist`（如有前端影响）。
- **UI / 交互改动**：除类型检查与单测外，按卡片要求截图核对明暗主题与中英文界面。
- **Canvas Agent 改动**：`npm run canvas-agent:test`，必要时执行 `npm run canvas-agent:sidecar && npm run canvas-agent:sidecar:smoke`。
- **真实入口 `verify` 冒烟**：暂无一键驱动完整 Tauri 桌面端主旅程的自动化 `verify` 脚本；端到端人工验收与控制面联调方式见 [SPEC.md](SPEC.md) 未决问题及 [admin-guide.md](admin-guide.md)。

## 5. 构建与正式发布

- **安装包构建**：Windows（NSIS `.exe`）与 macOS（Universal `.dmg` / `.app`）正式安装包**统一通过 GitHub Actions**（[build.yml](../.github/workflows/build.yml)）构建，触发方式为推送 `v*` tag 或手动触发 `workflow_dispatch`。CI 会注入 `LUMINA_CONTROL_PLANE_URL`（默认 `https://luminae.wmj.lol`）、执行 `canvas-agent:test`、`tauri build` 并对可执行产物运行 `check-white-label.mjs`。
- **版本发布流程**：
  1. 将本次更新日志写入 `docs/releases/vx.y.z.md`（正文只保留 `## 新增`、`## 优化`、`## 修复` 等二级标题分组与列表项，不写 `# vx.y.z` 总标题、范围说明或完整提交清单，空分组省略）。
  2. 执行 `npm run release -- <patch|minor|major|x.y.z> --notes-file docs/releases/vx.y.z.md`（用户明确说「推送更新」且未指定版本号时默认 `patch`），自动同步版本号、提交、打 annotated tag 并推送触发 GitHub Actions。

## 6. 未决问题（Open Questions）

- **Lint / Format 脚本缺失**：仓库存在 [eslint.config.js](../eslint.config.js)，但 [package.json](../package.json) 未定义 `lint` 或 `format` 脚本（由 `tsc` 与编辑器检查承担，待决定是否补充 `npm run lint`）。
- **自动化 `verify` 入口缺失**：尚未建立可重复运行两遍一致通过的桌面主旅程冒烟脚本，当前发布前需人工核对 GitHub Actions 安装包。
