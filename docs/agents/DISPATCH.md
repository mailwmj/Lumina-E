# 派工配置（lead 用）

> 方法：team-lead skill。本文件只记录 `Lumina-E` 仓库自身的派工配置；与 skill 冲突时以本文件为准。控制面服务端 `tranapi`（`mailwmj/tranapi`，本地同级 `../tranapi`）拥有独立的 `docs/agents/DISPATCH.md`，两端通过接口契约与跨仓规则保持强关联（见 §7）。

## 0. 先问用户

- 要问：发版（含「推送更新」口令）；改动仓库可见性或 GitHub Actions 构建策略；把真实上游 Key 发往任何外部服务；推翻 [decisions.md](decisions.md) 已记录的决定；联调涉及在服务端部署或变更（转由 `tranapi` 走其先问流程）。
- 不用问：评审或验收通过的卡片合并并推送到 `Lumina-E` `main`；建分支、worktree、本机运行测试与校验命令。
- 协调者（Lead）是否写应用代码：不写（只写文档/卡片/配置，应用代码与测试由任务卡派工完成）。

## 1. 机器与边界

| 机器 | Paseo host | 能做 | 不能做 |
|---|---|---|---|
| mir-A5（本机） | 本 host | 全部实现、测试、轻量前端构建、评审 | 不在本机出正式安装包（安装包统一走 GitHub Actions） |
| 东京 VPS | 非 Paseo，`ssh tokyo` | 本仓库不直接部署（仅服务端 `tranapi` 在用户同意后部署） | 动其它站点（ashare、clash、shiye、thor-paseo）与端口 2222/13389/21118/3001/18443 |
| Home-PC | `srv_6ldXy4lma29O` | 本项目不用（当前 offline） | — |

- 本机卡片边界见 [card-clauses.md](card-clauses.md) 第 1 条（只在分配 worktree 内工作，不检查本机网络、仓库外文件或系统信息，回复与文件不写机器细节）。

## 2. 并发与工作目录

- 同时最多 5 个 agent。
- worktree：`git worktree add /home/mir/Documents/worktrees/Lumina-E/<card> -b card/<card>-<slug> origin/main`，一个 worktree 一个写入者。
- Rust 构建共用 `CARGO_TARGET_DIR=/home/mir/.cache/lumina-e-target`、`CARGO_BUILD_JOBS=6`（锁会让并发构建排队，属正常）。
- 端口：`npm run dev`/`tauri dev` 固定 `1420/1421`，同一时间只允许一张卡运行（默认禁跑）；`canvas-agent` 桥接默认端口 `17372`，测试不得占用默认端口。
- 数据库：自动化测试严禁读写本机 `app_data_dir/projects.db`、`session.bin` 或真实 `lumina.log`。
- 安装包构建：Windows 与 macOS 正式构建统一通过 GitHub Actions（[.github/workflows/build.yml](../../.github/workflows/build.yml)）执行。

## 3. 模型路由

| 工作 | 首选 | 备选 | 思考档 |
|---|---|---|---|
| 技术方案、接口、卡片、验收 | 当前 Lead（强推理模型，与评审异族） | — | — |
| Rust / 逻辑实现 | `agy` `gemini-4-neon` | `codex` `gpt-6.2-sol` | `xhigh` |
| 客户端界面 | `agy` `gemini-4-neon` | `agy` `gemini-4-hydrogen` | `xhigh` |
| 独立规划师 | `codex` `gpt-6.2-sol` | `agy` `gemini-4-hydrogen` | `xhigh` |
| 文案顾问（UI / i18n 文案） | `agy` `gemini-4-hydrogen` | — | `high` |
| 测试、构建、长脚本、协议冒烟 | `pi` `tb-ds/deepseek-flash` | `deepseek-harness-native` `tk/deepseek-flash` | `high` |
| 常驻文书助手 / 杂项清理（文档、模板、小修核验） | `pi` `tb-ds/deepseek-flash` | `deepseek-harness-native` `tk/deepseek-flash` | `high` |
| 代码评审、计划评审 | `agy` `gemini-4-carbon` | `codex` `gpt-6.1-terra`（`xhigh`） | `high`（Carbon 最高档） |
| 复杂卡独立探针验证 | `codex` `gpt-6.2-sol` | `pi` `tk-gpt/gpt-6.1-sol`（独立额度） | `xhigh` |
| 事实核对、代码搜索 | `claude` `claude-haiku-5-5` | — | 默认 |

- **谁评审谁**：实现与评审异族或加异族探针验证；`Neon` 写界面时卡片必须写行数上限、要求标准组件、禁止主代码中出现仅测试用代码；`Carbon` 与 `Neon` 同属 Gemini，触及敏感区（§4）时另加 `Sol` 探针验证。
- 本机 `list_models` 其余未纳入 `team-lead` skill `models.md` 的模型（如 `claude-fable-5-2`、`claude-sonnet-5-5`、`gpt-6.2-astra`、`gpt-6-luna`、`gemini-pro-orchestrator-*`、`tk/qwen3.8-flash`、`tk/glm-5.3-flash`）暂不启用，除非用户另行指定。

## 4. 阻塞项、敏感区、兼容性

- **只有以下情况挡合并**（需有具体触发路径）：上游 Key、上游域名、供应商名、真实模型名或上游原始报错能到达 WebView、磁盘（SQLite/WAL、日志、项目文件、导出物）或安装包；鉴权可绕过（越权、停用后仍能取配置）；用户项目数据丢失；`npx tsc --noEmit`、`cargo check`、相关测试、`npm run check:white-label -- dist` 未过。
- **敏感区**（触及则必审且用最高思考档；**普通简单卡不强制评审**）：`src-tauri/src/managed/*`、路由注入与错误码化、Agent 流转发。
- **兼容性**：无。被替换的代码直接删除，不做迁移；企业版使用独立应用标识与全新数据目录。

## 5. 卡片约定

- 分支 `card/<卡号>-<slug>`；提交沿用 Conventional Commits（`feat:`/`fix:`/`docs:`/`refactor:`/`test:`），不附加 `Co-Authored-By` 行。
- 卡号：Lumina-E 功能/修复为 `L<n>`，跨端联调为 `G<n>`。
- 自检命令：详见 [docs/DEVELOPMENT.md](../DEVELOPMENT.md)（按改动范围执行 `npx tsc --noEmit`、`npx vitest run`、`cd src-tauri && cargo check && cargo test`、`npm run canvas-agent:test`、`npm run build`、`npm run check:white-label -- dist`；有界面改动时截图）。
- 公共条款：[docs/agents/card-clauses.md](card-clauses.md)（每张卡末尾附上）。
- 报告：详细证据写到 worktree 内 `.reports/<卡号>.md`（已 gitignore），回复只给结论，≤1200 字。

## 6. 决策记录

- [docs/agents/decisions.md](decisions.md)。

## 7. 与 `tranapi` 的跨仓库关联

- 控制面仓库：`mailwmj/tranapi`（本地同级 `../tranapi`），其自身派工与进度见 `../tranapi/docs/agents/DISPATCH.md` 与 `../tranapi/docs/agents/tracker.md`。
- 凡涉及 `/api/v1/client/*` 接口、`adapter_type`、`request_profile`、`ttl_seconds` 或用量上报字段的变更，必须以 `../tranapi/docs/contract.md` 与 `../tranapi/docs/model-profiles.md` 为对齐基准，并同步更新两边文档、协议测试与 `tracker.md`。
