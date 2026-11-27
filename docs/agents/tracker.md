# 进度与遗留

## 进行中（2026-11-27）

- L1 会话层、B2 管理后台、B1.1 加固。

## 最近完成

- S1 协议冒烟 → tranapi `main` `46cdba4`（报告 `spikes/protocol-report.md`；测试 Key 无文本模型，SSE 样例缺，L4 用 OpenAI 规范自造样例；响应头 `x-zntcode-node` 不得转发/记录）。

- B1 tranapi 核心 → tranapi `main` `9614abf`（审 Carbon APPROVE、探针 Sol，均在 37be625）。

## 携带的建议（下一张碰到同区域的卡处理）

### tranapi（计划卡 B1.1，B2 合并后派给 B1 原会话）
- Key 最小长度校验（≥16），否则 `key_hint` 末 4 位即全文（Sol 探针 short-key）。
- `request_profile` 拒绝 `__proto__` 等原型键；revision 规范化按 UTF-16 码点排序所有层级的键（Sol 探针 profile）。
- 只改 Key 的 `note` 不推进 `updated_at`，避免无谓的 `route_changed`（Carbon 建议 3）。
- `rotateClientSession` 过期分支在事务提交后再抛 401（Carbon 建议 1）。
- 登录、刷新字段长度上限，超长输入在 scrypt 前拒绝（Sol）。
- 管理端列表过滤参数用 Zod 枚举校验（Carbon 建议 2）。
- 测试补：access/refresh 时间戳过期 401；停用员工调 change-password 403（Carbon 建议 4）。
- 企业/员工/供应商一期只停用不删除；`docs/contract.md` 写明。
