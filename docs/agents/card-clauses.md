# 卡片公共条款（附在每张卡末尾）

- 只在本卡的 worktree 内工作；不检查本机网络、仓库外文件或系统信息；回复和文件里不写机器细节；缺工具或事实时提问。
- 先读：仓库根 `AGENTS.md`、任务相关的 `docs/SPEC.md` / `docs/ARCHITECTURE.md` / `docs/DEVELOPMENT.md` / `docs/DESIGN.md`（以 `git show origin/main:<path>` 为准，不以本分支为准）。
- 不新增卡片未点名的依赖；不加卡片接口以外的抽象；主代码中不写仅测试用的代码；用平台标准组件，自定义需写明理由。超过估算行数约 1.5 倍时先简化再交付。
- 白标红线：上游 Key、上游域名、供应商名、真实模型名、上游原始报错不得出现在 WebView、日志、SQLite、项目文件、导出物和提交的测试样例里。测试中用 `test-key-SENTINEL-<随机>`、`upstream.invalid` 这类标记，并断言它们不出现。
- Rust 构建使用 `CARGO_TARGET_DIR=/home/mir/.cache/lumina-e-target CARGO_BUILD_JOBS=6`；长命令同步运行并给足超时。
- 不运行 `npm run dev`/`tauri dev`，除非本卡写明。
- 详细证据写到 `.reports/<卡号>.md`（该目录已 gitignore，不得 `git add -f` 提交）；最后回复首词为 DONE / PARTIAL / NEEDS-INPUT / STUCK，随后结论、提交哈希、每条验收一行、遗留项，≤1200 字。
- 结束前停止本会话启动的后台进程，只删除本会话创建的临时文件。
