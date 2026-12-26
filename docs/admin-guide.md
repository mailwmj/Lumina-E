# 企业托管管理后台使用说明

> 管理后台地址：`https://luminae.wmj.lol/admin`（使用已创建的超级管理员账号登录）。

## 整体配置顺序

按以下 5 步依次配置，即可让员工在 Lumina-E 客户端正常登录、生图与使用内置 Agent：

```text
① 供应商管理  →  ② 白标模型  →  ③ 企业管理  →  ④ 员工管理  →  ⑤ 上游 Key（绑定并测试）
```

> **核心逻辑**：白标模型挂在供应商下；**上游 Key** 把「企业/员工 + 供应商 + 分组」连接起来。员工客户端里能看到哪些模型，取决于该员工能否命中对应供应商与分组的**生效中 Key**。

---

## 第 1 步：录入供应商（供应商管理 → 新建供应商）

> 如果同一个上游同时提供生图与对话接口，**建议建两条供应商**，分别选择图片适配器与 `openai_chat`。

| 字段 | 填写方式 | 说明 |
|---|---|---|
| **编码** | 唯一英文/数字/`-`/`_` 标识（如 `img-main`、`chat-main`） | 仅后台内部区分用，不会下发给员工 |
| **名称** | 便于管理员识别的名称（如 `主生图通道`、`主文本通道`） | 仅后台展示与下拉选择用 |
| **适配器** | `openai_image_async` / `openai_image` / `gemini_image` / `openai_chat` / `znt_video_relay` / `fluxport_video_relay` | 见下方说明 |
| **鉴权方式** | `bearer` / `x-api-key` / `x-goog-api-key` | OpenAI 兼容接口通常选 **`bearer`**；原生 Gemini 选 `x-goog-api-key` |
| **Base URL** | 按适配器填写根路径（见下方规则） | 不要写到具体子路径（如 `/chat/completions`） |
| **状态** | `正常` | 停用后该供应商下所有模型停止下发 |
| **extra_headers (JSON)** | 一般保持 `{}` | 上游要求固定扩展头时才填，值必须为字符串 |

### 适配器与 Base URL 填写规则

- **`openai_image_async`**（OpenAI 兼容异步生图，提交后返回任务 ID 轮询）：Base URL **需带 `/v1`**（例：`https://img.upstream.invalid/v1`）。
- **`openai_image`**（标准 OpenAI 同步生图，`/images/generations` 直接返回结果）：Base URL **需带 `/v1`**。
- **`openai_chat`**（提示词润色、文本生成节点、内置 Agent，`/chat/completions`）：Base URL **需带 `/v1`**（例：`https://chat.upstream.invalid/v1`）。
- **`gemini_image`**（原生 Gemini `generateContent` 生图协议）：Base URL 填到版本路径（例：`https://img.upstream.invalid/v1beta`；只填域名时客户端会自动补 `/v1beta`）。

---

## 第 2 步：配置白标模型（白标模型 → 新建模型）

### 通用字段

- **公开模型 ID**：客户端内部标识与导出文件名前缀。**员工可见，请使用纯白标命名，不要含供应商名或真实模型名**（例：`studio-image-pro`、`studio-chat-fast`）。
- **显示名称**：员工在客户端下拉列表里看到的名称（例：`绘图模型 Pro`、`智能助手`）。
- **能力类型**：生图/改图/分镜选 `image`；润色/文本节点/内置 Agent 选 `text`。
- **供应商**：选择第 1 步创建的对应供应商。
- **上游模型 ID**：填写上游接口实际要求的真实模型名（仅在客户端内存路由中使用，员工不可见）。
- **分组编码**：默认 `*`。仅当同一供应商下不同模型需要绑定**不同分组的 Key** 时才填写具体分组名（如 `group-pro`、`group-flash`），第 5 步绑 Key 时填写一致的分组即可精确匹配。
- **排序**：数字越小在客户端下拉列表越靠前（如 `10`、`20`、`30`）。
- **启用**：勾选才会下发给客户端。

### A. 生图模型（`capability = image`）

- **支持编辑**：该模型支持参考图编辑 / 局部修改 / 批量补全时勾选；未勾选时，员工连接参考图会被客户端拦截。
- **最大参考图数**：支持编辑时按上游上限填写（如 `4`、`8`），不支持编辑填 `0`。
- **支持视觉 / 支持工具 / `reasoning_efforts`**：不勾选 / 留空。
- **`options`（JSON，建议生图模型必填）**——控制客户端展示的比例和分辨率选项：

```json
{
  "aspect_ratios": ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"],
  "resolutions": ["1K", "2K", "4K"],
  "default_aspect_ratio": "1:1",
  "default_resolution": "1K"
}
```

- **`request_profile`（JSON）**——控制客户端向上游发送请求的参数格式：
  - **常见异步生图模型（`openai_image_async`，带 `quality` + 档位 `1K/2K/4K`）**：

    ```json
    {
      "quality": "high",
      "size_mode": "tier",
      "allowed_size_tiers": ["1K", "2K", "4K"],
      "send_ratio": true,
      "response_format": "url",
      "async_mode": true,
      "supports_reference_images": true
    }
    ```

  - **不接受 `quality` 的异步生图模型（如支持 `512` 档位）**：将 `"quality"` 改为 `"omit"`，`"allowed_size_tiers"` 改为 `["512", "1K", "2K", "4K"]`。
  - **标准 OpenAI 同步生图（`openai_image`）**：

    ```json
    {
      "quality": "from_resolution",
      "size_mode": "standard_buckets",
      "send_ratio": false,
      "response_format": "omit",
      "async_mode": false,
      "supports_reference_images": true
    }
    ```

  - **原生 Gemini 生图（`gemini_image`）**：填 `{}`（若禁止参考图填 `{"supports_reference_images": false}`）。
  - 完整字段说明与各模型现成配置参考见 `tranapi` 仓库的 `docs/model-profiles.md`。

### B. 文本 / Agent 模型（`capability = text`）

- **支持编辑 / 最大参考图数**：不勾选 / 填 `0`。
- **支持视觉**：模型支持识图（Agent 查看画布图片、带图润色）时勾选；未勾选时客户端会自动隐藏 Agent 的看图工具。
- **支持工具**：给内置 Agent 使用（调画布工具生图/改图）**必须勾选**；仅做纯文本润色可不勾。
- **`reasoning_efforts`**：支持思考档位切换时填逗号分隔（如 `low, medium, high`）；不支持则留空。
- **`options`**：留空。
- **`request_profile`（JSON）**：
  - 标准 OpenAI 思考参数（透传 `reasoning_effort`）：填 `{}`；
  - 需转换为 `thinking: {"type": "enabled"}` 的模型：填 `{"reasoning_param": "thinking"}`；
  - 不支持思考参数（避免多余字段报 400）：填 `{"reasoning_param": "none"}`。

### C. 视频生成（`capability = video`）

- 两家视频供应商分别建通道。ZNT 选择 `znt_video_relay` 和 `https://zntcode.net/v1`，FluxPort 选择 `fluxport_video_relay` 和 `https://api.uselg.top/v1`。均使用 `bearer`，为企业或员工绑定对应视频分组 Key。
- FluxPort 由 TranAPI 直接提交 Base64 图片。音视频参考需要服务端启用 `TRANAPI_PUBLIC_ORIGIN`，由上游读取带签名的临时文件。任务结束后服务端撤销链接并清理文件。用户直接在视频生成节点连接本地素材。
- 在白标模型中选择视频预设，核对上游 ID、时长、画幅和素材上限。设置员工可见的公开 ID、名称和排序。价目表按分辨率录入视频生成的每秒或每条成本、售价。
- 新版客户端通过 `relay_video` 声明支持。旧版继续使用原目录。画布在「视频生成」中连接素材，首尾帧按顺序选择。参考素材合计最多 35 MiB，成片最多 256 MiB，下载到本地项目。连接中断后优先查询原任务。

---

## 第 3 步：新建企业（企业管理 → 新建企业）

- 填写 **企业名称**；
- **有效期**：留空表示永久；设置截止时间后，到期会自动禁止该企业员工继续使用；
- **备注**：可选，点击保存即可（企业编码由服务端自动生成，无需手填）。

---

## 第 4 步：创建员工（员工管理 → 新建员工 / 批量建号）

- **单个新建**：选择所属企业，填写**用户名**（全局唯一，客户端登录用）、**姓名**（客户端账号面板展示）、**初始密码**（8–128 位非空白字符），建议勾选「首次登录需修改密码」。
- **批量建号**：选择所属企业后，每行填 `用户名,姓名,初始密码`（支持中英文逗号，单次最多 500 条）。

---

## 第 5 步：绑定上游 Key 并测试（上游 Key → 绑定 Key）

1. 选择 **企业**、**员工**（不选 =「企业兜底」，整家企业共用该 Key；选择具体员工 = 单独覆盖）、**供应商**、**分组**（默认 `*`，需与白标模型分组一致），粘贴上游 API Key 提交。
2. Key 经服务端 AES-256-GCM 加密落库，后台仅显示末 4 位。提交后建议点击该行 **「测试」** 按钮：
   - **连通 (200)**：Base URL、鉴权方式与 Key 均正常；
   - **失败 (401/403)**：检查 Key 是否有效、额度是否足够或鉴权方式是否匹配；
   - **失败 (404)** 或 **网络失败**：检查 Base URL 是否漏了 `/v1` 或上游地址不可达。

### Key 四级匹配规则（优先级从高到低）

1. 员工专属 + 精确分组
2. 员工专属 + `*`
3. 企业兜底 + 精确分组
4. 企业兜底 + `*`

> 四级均未命中时，该模型不会下发到该员工的客户端，因此可通过是否绑定对应供应商/分组的 Key 来按企业或按员工控制可见模型范围。

---

## 日常运维速查

- **热切换上游 / 换 Key（无需重发客户端）**：
  - 切换供应商或真实上游模型：直接编辑白标模型并保存；
  - 更换 Key：在「上游 Key」页点击「替换」（或先「吊销」再重新绑定）。
  - 客户端最多 **60 秒**自动刷新生效；进行中的旧任务若命中路由变更会安全终止并提示路由已切换。
- **员工离职 / 权限收回**：
  - 在「员工管理」点击「停用」「强制下线」或「删除」，已有设备最多 **60 秒**内强制退回登录页。
  - 若需立即阻断在途调用，可同时吊销或替换对应上游 Key。
- **清理测试数据的推荐顺序**：
  - 先删除白标模型 → 吊销 Key（或直接删除企业，会事务级联删除其所有普通员工、会话与绑定的 Key）→ 再删除无关联模型和无生效 Key 的供应商。
- **服务器侧运维（主密钥备份、创建超管、查看日志、数据库恢复）**：见 `tranapi` 仓库的 `deploy/README.md`。
