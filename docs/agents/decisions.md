# 决策记录

## 2026-12-13 内置 Agent 生图前需用户确认（用户要求）

- 每次内置 Agent 调用 `generate_image` 都需用户确认提示词，始终开启。修改意见随拒绝回给模型，重写后再次确认；未批准不建节点、不计图片额度。提案合计超过剩余额度时，确认卡展示本轮剩余张数和多提案的分配顺序，不预扣额度。单独取消不触发续跑；若同一步的问卡已得到有效答案，待所有卡处理完后继续对话，不执行被取消的生图。重载会话时，仅有批准记录、没有工具结果的提案关闭为已取消，不重放调用，也不取消已由画布节点接管的任务。外部 Agent 的 MCP 生图流程不变。

## 2026-11-27 企业托管模式一期（一期规格与架构已承接至 `docs/SPEC.md`、`docs/ARCHITECTURE.md`）

- Lumina-E 是独立的企业产品，不再合并公开版 `mailwmj/Lumina`；自填 Key（BYOK）设置直接删除，不做双构建。
- 一期范围：生图、改图、分镜、批量 AI 补全走白标路由；润色、文本生成节点、内置 Agent 走后台下发的 `openai_chat`，Agent 的 LLM 请求由 Rust 发出；员工不能自填 Key；视频节点隐藏。
- 账单、用量上报、上游对账本期不做，用户在上游后台人工查看。（注：后续于 `v0.2.64` 已补入按 Key 维度的图片用量本地 Outbox 上报。）
- 服务端 tranapi 部署在东京 VPS，域名 `luminae.wmj.lol`；私有仓库 `mailwmj/tranapi`。
- 登录体验以「对员工最友好」为准：登录一次，之后自动续期，直到后台停用或长期不用。登录状态由软件自己管理（加密会话文件），不用系统钥匙串。
- 企业员工系统：Windows 与 macOS。
- 模型分工：方案由 lead 写；实现（Rust、逻辑、界面）用 Neon xhigh；评审用 Carbon；最多并行 5 个 agent。
- （晚些）同意部署 tranapi 到东京 VPS；Lumina-E 打包用 GitHub Actions（现有 `.github/workflows/build.yml`）。
- 文本上游：DeepSeek 兼容端点（OpenAI chat completions，base_url 需带 `/v1`），模型 `deepseek-flash`；Key 只存本机 `worktrees/tranapi/S1/.env.spike`（0600，gitignore）与 tranapi 后台。
- （lead，2026-11-27）L2 两轮评审后仍有 4 项小阻塞（任务元数据仍含域名、ICC 描述带品牌、GIF 循环被删、重登时在途轮询被判不可重试）：开第三轮窄修，由 lead 用验证者的复现脚本核对，不再开完整评审。生成图一律按 sRGB 处理，删除 ICC。
- （lead，2026-11-27）Agent 流式回复不再对 choices 内容做 Key/host 替换：逐字段尾部缓冲两轮验证后仍有乱序、丢字、非法 JSON 与绕过，而上游把 Key/host 写进回复正文的概率很低。保留：顶层字段白名单、`model` 与 `id` 改写、错误码化；`polish_text`/`generate_text` 的最终字符串仍替换 Key/host。接受的残余风险：上游网关把含域名的报错当作正文返回时，员工可能看到域名。
- （2026-11-28，经另一会话转达）用户将 `mailwmj/Lumina-E` 设为 public 以使用免费 GitHub Actions；超管账号 `mailwmj` 已在服务器创建，凭据存本机 `~/lumina-e2e.env`（0600）。lead 提醒：公开仓库的文档与 git 历史含上游供应商名与地址，违背白标需求，建议改回 private——待用户决定。
- （2026-11-28）G 卡项 #6（停用员工在路由缓存期内仍可命中缓存路由）：用户决定只调短服务端 `tranapi` 的 `ttl_seconds`（`900 → 60` 秒，提交 `0c2dde5`），不改客户端代码、不重打安装包；停用与热切换最多 60 秒生效。

## 2026-12-04 文档体系规范化与派工配置

- 按 `team-lead` 规范重建全套文档：删除分叉前的过期/历史文档（不保留历史档案以避免模型污染），建立 `docs/SPEC.md`、`docs/ARCHITECTURE.md`、`docs/DEVELOPMENT.md`、`docs/DESIGN.md`，精简 `AGENTS.md` 为入口与索引。
- Issue tracker 与标签文档统一指向 `mailwmj/Lumina-E`；日常进度与交接事实保留在 `docs/agents/tracker.md`。
- 派工路由更新：独立规划师用 `codex gpt-6.2-sol`（`xhigh`），文案顾问用 `agy gemini-4-hydrogen`（`high`），测试与常驻文书/杂项任务均用 `pi tb-ds/deepseek-flash`（`high`）；移除卡片提交强制 `Co-Authored-By` 要求；简单卡不强制评审（仅中/复杂卡或触及核心安全敏感区时评审）。
- 安装包构建统一使用 GitHub Actions。
- `Lumina-E` 与 `tranapi` 保持独立维护（各自拥有完整的 `docs/` 与 `docs/agents/`），同时在 `AGENTS.md`、`SPEC.md`、`ARCHITECTURE.md`、`DISPATCH.md` 与 `tracker.md` 建立双向契约锚点，以 `../tranapi/docs/contract.md` 与 `../tranapi/docs/model-profiles.md` 保证客户端与控制面同步演进。

## 2026-12-04 3D 模型与组件拆分节点

- 新增画布节点「3D 模型」与「3D 组件拆分」，上游只接腾讯 TokenHub 的 Hy3D（3D 模型用 3.6，拆分用组件模型）；方案见 `docs/plans/2026-12-04-3d-model-nodes.md`（已交付后删除，见 git `8fd48e9`）。
- 交互按 UX 重做：支持多视图（8 视角）、去除背景、自动压缩大图等延伸能力，不照搬 Lumina 现有生图节点的紧凑形态。
- 3D 与去背景 API 统一托管到 tranapi（服务端中转，上游 Key 不下发客户端）。
- 用户提供的 TokenHub API Key 只放在 `worktrees/Lumina-E/S0/.env.spike`（0600，gitignore），用于上游实测。
- 正式实现分工：后端（Rust 与 tranapi）`codex gpt-6.2-sol`；前端 `agy gemini-4-neon`；`pi tb-ds/deepseek-flash` 做独立测试与其余杂项（调研、探针、构建、文书）。评审仍用 `agy gemini-4-carbon`；后端敏感区的独立探针由 deepseek 承担（与 Sol 异族）。
- （2026-12-05）正式实现优先复用 P3D Demo（`card/P3D-node-demo` 的 `prototypes/model3d/`）的组件与样式，避免重写浪费；质量优先，复用到什么程度由 lead 决定。用户已确认 Demo 交互方向（生成进度在产物节点、拆分节点不重复显示预览、下载沿用图片下载结构加格式选择）。
- （2026-12-05）用户授权：3D 功能完成后，tranapi 部署到东京 VPS、Lumina-E 发版并由 GitHub Actions 打包，两者都发布，不再逐次询问。计划评审用 `antigravity gemini-4-neon`。任一模型额度不足（agy、codex 等）时由 `pi tb-ds/deepseek-flash` 兜底。
- （2026-12-05）用户决定「去除背景」改为**原地替换原图、不保留原图**（理由：新建节点让画布很乱）。lead 已提示与红线 #2「不覆盖原节点」冲突，用户坚持；红线 #2 增设此唯一例外。实现约束：替换是一步可撤销的历史记录；画布上不再保留原图；原图文件本期不从磁盘删除（现有 `prune_unreferenced_images` 只扫全局 `images/`，项目 `uploads/`、`outputs/images/` 不在其内，扩展回收另立待办）。
- （2026-12-05）生产后台三个中转模型显示名当前为上游名，用户自己在后台改为白标名称；lead 不改生产模型配置，也不加后台禁词校验（用户未选）。

## 2026-12-06 光锥 3D 作为第二个 3D 上游

- 接入第三方「光锥」3D 服务（用户以为是混元 3.6；lead 实测其账号池标注 `hy-3d-3.1`，且为个人账号池，已告知用户），作为 tranapi 第二个 3D 中转上游，与 TokenHub 并存；方案 `docs/plans/2026-12-06-guangzhui-3d.md`（已交付后删除，见 git `8fd48e9`）。
- 客户端显示面数档位，按模型隐藏上游不支持的参数（契约字段 `face_count.choices`、`extra_params`）；不采用服务端就近取整或静默忽略。
- 光锥生成的模型第一期不支持组件拆分。
- 计费按次：光锥固定 80 积分/次、仅成功扣费，tranapi 只在上游完成时记 `billable_units=1`，成本价 0.8 元。
- 账号密码只存本机 `~/.config/lumina-e-secrets/guangzhui.env`（仓库外，0600），生产由管理员在后台以「账号:密码」录入。
- 分工：方案 lead；计划评审与 tranapi 代码评审 `antigravity gemini-4-neon` high；实现与独立测试 `pi tb-ds/deepseek-flash` high（独立测试用新会话）；客户端卡不做代码评审（lead 看 diff 与截图）。
- 用户授权：本功能推进到 tranapi 部署上线与 Lumina-E 发版，安装包用 GitHub Actions，不再逐次询问。

## 2026-12-07 指令文本以检查替代，按消融结果裁剪

- 用户要求：能机检的规则改成 lint/测试后删掉对应文字，其余文字须经预注册的盲评消融（较大文本集中位数领先 ≥ 2/20 分才保留）。证据在 `.reports/doc-ablation/`（scorecard、预注册、转录、diff、裁判输出）。
- 结果：A 全量 18.0 / B 仅领域 19.5 / C 最小 19.5；18 次运行无一次打开文档。据此删除 `docs/ARCHITECTURE.md`、`docs/DESIGN.md`、`docs/SPEC.md`、`CONTEXT.md`、`docs/agents/external-agent-mcp.md`（git `4bb1a10` 可取回）；根 `AGENTS.md` 只留检查覆盖不到的规则。
- 按预注册例外保留：`docs/adr/`、本目录 Lead 文件、`.agents/skills/lumina-canvas`（消费者不是实现 agent，只移出根索引）；`docs/admin-guide.md` 是人用运维手册，不在审计范围。
- `docs/agents/` 加入 `.ignore`：消融中 2 次失分都检索到 `tracker.md` 的过时备忘。

## 2026-12-12 画布图片按需多档显示

- 用户反馈放大图片不变清晰，要求「清晰且不影响性能」。lead 判断原两档方案（1024 预览 + 最多 1 张原图）结构上不优，测量证实：缩小看全局时无预览图整帧解码（60 张 919 MiB / 松手冻结 ~700ms），同屏多张放大只有 1 张清晰。
- 决定：每张图生成 512/1024/2048 档（源长边 > 档位 ×1.25 才生成）+ 顶档；停稳后按「首个不小于屏幕所需像素的档」分配，同屏总解码像素预算 32MP，按缩放点优先级降档。不允许放大显示（容差 1.0）。`previewImageUrl` 语义不变，档位存于节点数据 `displayTiers`，旧节点由后台补齐，无迁移。分镜帧、3D/视频节点不在范围。

