<div align="center">
  <img src="./src-tauri/icons/128x128@2x.png" width="84" height="84" alt="Lumina-E" />
  <h1>Lumina-E</h1>
  <p><strong>企业托管版桌面 AI 视觉创作节点工作台</strong></p>
</div>

Lumina-E 基于 Tauri 2 + React + `@xyflow/react` + Rust + SQLite（WAL）构建，面向企业团队提供无限节点画布创作、分镜编排、批量裁剪与固定画布 AI 补全、内置画布 Agent 协作及外部 MCP 桥接能力；模型目录、员工账号与上游路由均由控制面统一托管下发，客户端不持有任何上游供应商信息或密钥。

## 文档索引

- 开发、验证、发布与全局规则：[AGENTS.md](./AGENTS.md)
- 架构决策：[docs/adr/](./docs/adr/)
- 管理后台配置指南：[docs/admin-guide.md](./docs/admin-guide.md)
- 外部 Agent MCP 接入：[canvas-agent/README.md](./canvas-agent/README.md)
