# 自动检测更新与下载（U 系列）

> 决策（2026-12-13，用户确认）：
> 1. 更新清单 `latest.json` 与更新包同步到 VPS，由 `https://luminae.wmj.lol/updates/` 静态分发；GitHub Release 仍是构建产物的来源。
> 2. 强制更新（最低版本）以后可能需要，**本轮不做**；将来走 tranapi 下发 `min_version`，不在 `latest.json` 里预留字段。
> 3. 发现新版本先询问用户，同意后才下载；下载完成后再由用户决定何时重启安装。
>
> 平台：Windows x64（NSIS）+ macOS universal。无 Linux 包。

## 架构

```
GitHub Actions build.yml
  ├─ Windows: Lumina_X.Y.Z_x64-setup.exe + .sig
  ├─ macOS:   Lumina.app.tar.gz + .sig（另有 DMG 供首次安装）
  └─ release job: 生成 latest.json（URL 指向 luminae.wmj.lol/updates/vX.Y.Z/…）并上传为 Release 附件
        │
本地 npm run release:publish-update -- vX.Y.Z
  └─ gh release download → 校验 → rsync 到 tokyo:/srv/lumina-updates/vX.Y.Z/
     → 公网 HEAD 校验每个包 → 最后原子替换 /srv/lumina-updates/latest.json → 保留最近 3 个版本
        │
nginx  location ^~ /updates/ → alias /srv/lumina-updates/（latest.json 不缓存）
        │
客户端 tauri-plugin-updater（Rust 侧）：检查 → 询问 → 下载（进度事件）→ 询问 → 停 sidecar → 安装重启
```

签名：`tauri signer generate` 生成 minisign 密钥对。公钥写入 `tauri.conf.json` `plugins.updater.pubkey`；私钥与密码只放 GitHub Secrets `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，并离线备份。**私钥丢失 = 已安装客户端永远收不到更新。**

首次过渡：≤ v0.2.72 没有更新器，需手动安装第一个带更新器的版本。


公钥（已生成，私钥与密码在 lead 本机 `~/.tauri/`，不进仓库）：

```
dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDIyQzAwQ0E0M0QwRTc2MEMKUldRTWRnNDlwQXpBSXRUL0hIbnBjUjY4SS9Cc0xUQTc1Rll5UW9FK0ZWcXdCWVR5V0tNS0xQZE8K
```

## 外部操作（lead 执行，需用户确认）

- [x] 生成密钥对（2026-12-13，lead 本机 `~/.tauri/lumina-e-updater.*`）；按用户要求备份到私有仓库 `mailwmj/lumina-e-signing-backup`。
- [x] `gh secret set TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`（2026-12-13）。
- [x] VPS：建 `/srv/lumina-updates`，装 G2c 的 nginx 配置并 reload（2026-12-13，用户同意；旧配置备份 `/root/luminae.nginx.bak-20261213`；公网冒烟 latest.json 200 + no-cache、缺失 404、/healthz 200、API 401）。

## 卡片与路由

| 卡 | 仓库 | 实现 | 审查/测试 | 依赖 |
|---|---|---|---|---|
| G2a 发布链路 | Lumina-E | pi `tk-gpt/gpt-6.2-sol` xhigh | pi `tb-ds/deepseek-flash` high（新会话） | 无 |
| G2b 客户端 | Lumina-E | pi `tk-gpt/gpt-6.2-sol` xhigh | pi `tb-ds/deepseek-flash` high（新会话） | 无（与 G2a 并行；`tauri.conf.json` 两边改不同键） |
| G2c VPS 分发 | tranapi | pi `tk-gpt/gpt-6.2-sol` xhigh | lead 核对 | 无 |

实现者先在 `.reports/<卡号>-plan.md` 写技术方案并结束本轮（首词 `PLAN`），lead 审过后再写代码。

---

## G2a 发布链路：更新包、签名、清单与 VPS 同步

**[角色]** 你是 Lumina-E 发布链路实现者：让每次发版产出可被 Tauri 更新器验证的更新包与清单，并提供一条本地命令把它们安全地同步到 VPS。

**[边界]** 只在本卡 worktree 内工作。不改应用 Rust/前端代码，不改 `tauri.conf.json` 的 `plugins` 段（归 G2b）。不连接 VPS、不执行 `gh secret`、不推 tag、不触发 workflow；同步脚本只写代码和不连网的测试。

**[背景]** 先读（以 `git show origin/main:<path>` 为准）：本文件顶部「架构」；`AGENTS.md`「发布」；`.github/workflows/build.yml`（Windows 改名步骤约 95 行、macOS 改名约 205 行、release job）；`scripts/release.mjs`、`scripts/releaseNotes.mjs` 及其测试（沿用其 Node ESM + `node:test` 写法与目录习惯）；`package.json` scripts。Tauri v2 更新器格式：`bundle.createUpdaterArtifacts: true` 时 Windows NSIS 产出 `<name>-setup.exe` 与 `<name>-setup.exe.sig`，macOS 产出 `bundle/macos/Lumina.app.tar.gz` 与 `.sig`；`.sig` 内容即清单里的 `signature` 字符串；构建需环境变量 `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。动手前用 `npm view @tauri-apps/cli@<当前版本>` 或已安装包源码核对以上格式，有出入以实测为准并在方案里写明。

**[目标]** 打 tag 后 GitHub Release 含 Windows 更新包及签名、macOS `.app.tar.gz` 及签名、`latest.json`；`npm run release:publish-update -- vX.Y.Z` 能把它们按顺序同步到 `tokyo:/srv/lumina-updates/` 并在最后原子替换清单。

**[范围]**（估算 ≤350 行，测试另计）
- `src-tauri/tauri.conf.json`：只加 `bundle.createUpdaterArtifacts: true`。
- `build.yml`：两个构建步骤注入签名 Secret；Windows 改名时 `.sig` 同步改名为 `Lumina_${VERSION}_x64-setup.exe.sig`；macOS 把 `Lumina.app.tar.gz` 改名为 `Lumina_${VERSION}_universal.app.tar.gz`（`.sig` 同步）并上传为 artifact；release job 生成 `latest.json` 后与以上文件一起上传到 Release。原有 exe/DMG 上传行为不变。
- `scripts/updateManifest.mjs`：导出纯函数 `buildUpdateManifest({ version, notes, pubDate, baseUrl, windows: { file, signature }, macos: { file, signature } })`，输出 `{ version, notes, pub_date, platforms: { "windows-x86_64", "darwin-aarch64", "darwin-x86_64" } }`，URL = `${baseUrl}/v${version}/${file}`，两个 darwin 键相同；CLI 入口读签名文件与 `docs/releases/v${version}.md`。`baseUrl` 固定 `https://luminae.wmj.lol/updates`（常量，不做配置项）。
- `scripts/publishUpdate.mjs` + `package.json` 脚本 `release:publish-update`：
  1. `gh release download vX.Y.Z` 下载 `latest.json`、两个更新包、两个 `.sig` 到新建临时目录；
  2. 校验：清单版本 = tag；每个 URL 以 `${baseUrl}/vX.Y.Z/` 开头且文件名在下载集合内；清单签名与 `.sig` 文件内容一致；
  3. `rsync` 包与签名到 `tokyo:/srv/lumina-updates/vX.Y.Z/`；
  4. 对每个 URL 做公网 HEAD，必须 200 且 `Content-Length` 等于本地文件大小，否则退出非零且**不替换清单**；
  5. 上传 `latest.json` 为 `latest.json.tmp` 后远程 `mv` 覆盖；
  6. 删除 `/srv/lumina-updates/` 下除最新 3 个之外的 `v*` 目录（按 semver 排序，不按字符串）。
  远程主机名默认 `tokyo`，可用环境变量 `LUMINA_UPDATE_REMOTE` 覆盖。外部命令通过一个注入的 `run(cmd, args)` 执行，测试用假实现。
- `AGENTS.md`「发布」：补一句「Actions 完成后执行 `npm run release:publish-update -- vX.Y.Z`；签名私钥在 GitHub Secrets，丢失则已安装客户端无法更新」。
- 不在范围：客户端代码、nginx、强制更新。

**[验收]**
- `buildUpdateManifest`：给定输入 → 三个平台键齐全、darwin 两键 URL/签名相同、URL 拼接正确；缺 windows 或 macos 签名 → 抛错（单测）。
- CLI：签名文件不存在或 `docs/releases/vX.Y.Z.md` 不存在 → 退出非零（单测）。
- `publishUpdate`（假 `run`）：① 正常路径命令顺序为 download → rsync → HEAD×2 → 上传 tmp → mv → 清理，且 mv 在所有 HEAD 之后；② 任一 HEAD 非 200 或长度不符 → 不出现上传/mv 命令；③ 清单版本 ≠ tag、URL 前缀错误、签名与 `.sig` 不符 → 在 rsync 前退出；④ 清理保留 `v0.2.100` 而删除 `v0.2.99`（semver 排序）。
- `build.yml` 通过 `npx --yes actionlint`（若环境无法运行则在报告中说明）；人工比对改名与上传路径在报告中列出。
- `npm run verify` 通过。

**[停止条件]** 同一项 3 种方法失败即停；不改验收、不跳检查。范围外的失败检查：提交已完成工作后以 NEEDS-INPUT 停止。

**[交付]** 分支 `card/G2a-update-release`，Conventional Commits，不附 `Co-Authored-By`。报告 `.reports/G2a.md`。最后回复首词 DONE/PARTIAL/NEEDS-INPUT/STUCK。

---

## G2b 客户端：检查、询问、下载、重启安装

**[角色]** 你是 Lumina-E 客户端实现者：接入 Tauri 更新器，做成「发现 → 询问 → 下载 → 询问 → 重启安装」的流程。

**[边界]** 只在本卡 worktree 内工作。不改 `build.yml`、发布脚本和 `tauri.conf.json` 的 `bundle` 段（归 G2a）。不运行 `npm run dev`/`tauri dev`。不做强制更新、不做「跳过此版本」持久化。

**[背景]** 先读（以 `git show origin/main:<path>` 为准）：本文件顶部「决策」「架构」；`src-tauri/src/lib.rs`（插件注册约 215 行、命令注册）；`src-tauri/src/canvas_agent.rs`（`CanvasAgentProcess::stop` 173 行、`CanvasAgentManager` 191 行）；`src-tauri/capabilities/default.json`；`src/components/TitleBar.tsx`、`src/App.tsx`（挂载点约 201 行）；`src/components/ui/`（`UiModal`、`primitives`，复用现有组件）；`src/components/SettingsDialog.tsx`、`src/features/settings/SettingsOverview.tsx`；`src/features/canvas/domain/canvasNodes.ts`（`isGenerating` 字段）；`src/features/canvas/application/generationErrorReport.ts:91`（`getVersion` 用法）；i18n 键检查规则见 `npm run verify` 输出。用 `cargo` 拉到的 `tauri-plugin-updater` 源码核对 API（`UpdaterExt::updater()`、`check()` → `Option<Update>`、`Update::download(on_chunk, on_finish)` → `Vec<u8>`、`Update::install(bytes)`），以实际版本为准。

**[目标]** 发布新版后，已安装客户端在启动约 30 秒后（之后每 6 小时）发现新版本并询问；用户同意才下载并看到进度；下载完再询问；用户选择重启后安装并以新版本启动。

**[范围]**（估算 Rust ≤250 行、前端 ≤300 行，测试另计）
- 依赖（仅此两个）：`tauri-plugin-updater`、`tauri-plugin-process`（Rust crate）。不加 JS 包，前端只通过自有命令调用。
- `tauri.conf.json` 加 `plugins.updater`：`pubkey`（本文件上方公钥）、`endpoints: ["https://luminae.wmj.lol/updates/latest.json"]`、`windows.installMode: "passive"`。capability 只加实际需要的权限。
- `src-tauri/src/commands/updater.rs`（新）+ 托管状态 `AppUpdateState`：
  - `check_app_update() -> Option<{ version, notes }>`：保存待更新对象；无更新返回 `None`。
  - `download_app_update()`：无待更新 → 错误 `update_not_available`；正在下载 → 直接返回、不启动第二次下载；已下载同版本 → 直接返回。下载中发事件 `app-update-progress`，载荷 `{ downloaded, total }`（`total` 可为 null）。字节保存在状态里。
  - `install_app_update_and_restart()`：未下载完成 → 错误 `update_not_ready`；否则**先调用 canvas-agent 的停止**（给 `CanvasAgentManager` 加一个 `pub fn stop(&self)` 转调现有 `CanvasAgentProcess::stop`，不改其它行为），再 `install`，再 `app.restart()`。
  - 错误统一映射为码：`update_network`、`update_signature`、`update_not_available`、`update_not_ready`、`update_install_failed`；返回给前端的错误不含 URL、路径或原始错误文本；原始错误只以 `warn` 写一次日志。
- 前端（`src/features/app-update/` 新目录）：
  - 调度：生产构建下启动 30s 后检查，之后每 6h；`import.meta.env.DEV` 下不自动检查。自动检查失败静默。
  - 发现新版本：用现有 `UiModal`/primitives 做非阻塞提示（右下角卡片或同等，不遮挡画布操作），标题「发现新版本 X.Y.Z」，可展开更新说明（纯文本渲染，不用 `dangerouslySetInnerHTML`），按钮「下载」「稍后」。「稍后」后本次运行不再提示该版本，更高版本仍提示。
  - 下载中：进度条（`total` 为 null 时显示不确定进度）。失败：显示错误码对应文案与「重试」。
  - 下载完成：「重启更新」「稍后」。点重启时若当前画布任一节点 `isGenerating === true`，先二次确认。
  - 设置页（`SettingsOverview`）：当前版本号 + 「检查更新」按钮；手动检查的结果（已是最新 / 发现新版本 / 失败）要有反馈，发现新版本时走同一提示。
  - 所有文案中英两份 i18n 键；不加多余说明文字。
- `docs/adr/0004-app-updates-via-vps-manifest.md`：记录本文件三条决策与签名私钥风险。
- 不在范围：发布链路、nginx、强制更新、持久化跳过版本。

**[验收]**
- Rust 单测（状态机用可替换的下载/安装函数，不连网）：无待更新时下载 → `update_not_available`；并发两次下载 → 下载函数只被调用一次；未下载时安装 → `update_not_ready`；安装路径中 canvas-agent 停止先于 install 被调用；错误映射后的字符串不含哨兵 URL `https://upstream.invalid/x` 与路径。
- `tauri.conf.json` 能被 `cargo test`/`cargo check` 正常加载（插件配置解析通过），`cargo test` 通过。
- 前端单测：检查返回新版本 → 出现提示；「稍后」后同版本再次检查 → 不提示，更高版本 → 提示；点「下载」→ 调用下载命令，进度事件更新进度条；下载失败 → 显示错误与重试；完成后点重启：有 `isGenerating` 节点 → 先确认，确认后才调用安装命令，取消则不调用；DEV 下不自动检查；手动检查「已是最新」有反馈。
- 截图（vitest 浏览器模式或组件渲染截图任选现有方式；若项目无截图手段，在报告中写明并给出渲染 DOM 快照）：发现新版本、下载中、待重启三态。
- `npm run verify`、`cargo test`、`npx vite build && npm run check:white-label -- dist`（0 命中）通过。

**[停止条件]** 同 G2a。

**[交付]** 分支 `card/G2b-update-client`。报告 `.reports/G2b.md`，并列出新增命令签名与事件名（file:line）。最后回复首词 DONE/PARTIAL/NEEDS-INPUT/STUCK。

---

## G2c tranapi：`/updates/` 静态分发

**[角色]** 你是 tranapi 部署配置维护者：给 `luminae.wmj.lol` 增加客户端更新文件的静态分发。

**[边界]** 只在 tranapi 本卡 worktree 内工作。不连接 VPS、不部署。

**[背景]** 读 `deploy/nginx-luminae.conf`、`deploy/README.md`、`deploy/first-install.sh`、`deploy/deploy.sh`。

**[目标]** 部署后 `https://luminae.wmj.lol/updates/<path>` 直接返回 `/srv/lumina-updates/<path>`，`latest.json` 不缓存，其它路由不变。

**[范围]**（估算 ≤60 行）
- `nginx-luminae.conf` 443 server 内加 `location ^~ /updates/ { alias /srv/lumina-updates/; access_log off; }`，并对 `= /updates/latest.json` 加 `Cache-Control: no-cache`（注意 `alias` 与嵌套/精确 location 的写法，用 `nginx -t` 等效方式验证语法：可在本机用 docker 或 `nginx -t -c` 临时配置，若无法运行写明）。
- `first-install.sh` 与 `deploy.sh` 确保 `/srv/lumina-updates` 存在（root 所有，755），幂等。
- `deploy/README.md` 记录目录用途、由 Lumina-E `npm run release:publish-update` 写入、保留最近 3 个版本。

**[验收]** 配置语法校验输出（或无法校验的说明）；`/updates/` 与 `/api/` 路由不互相影响（在报告里写明 location 匹配推导）；`npm run typecheck && npm test` 通过。

**[交付]** 分支 `card/G2c-update-static`，报告 `.reports/G2c.md`，回复首词规则同上。
