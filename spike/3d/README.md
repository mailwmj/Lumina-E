# TokenHub 3D 上游实测探针（S0）

只做调研，不改应用代码。所有脚本直连 TokenHub `https://tokenhub.tencentmaas.com/v1/api/3d/*`，
用 `.env.spike`（仓库根，已 gitignore）里的 `TOKENHUB_API_KEY` / `TOKENHUB_BASE`。

## 红线

- Key 只出现在 `Authorization: Bearer` 头，只发往 `TOKENHUB_BASE`；记录/日志/终端一律打码为 `sk-****`
  （`lib.mjs` 的 `redact()` 统一处理），脚本退出前 `assertNoKeyLeak()` 会扫一遍 `out/`。
- 请求体里的 base64 在记录中截断为 `<首 64 字符>…<len=N>`。
- `out/` 不提交（`out/` 内含原始响应、下载的模型与签名 URL）。

## 输入图片

`make-inputs.py`（纯 Python + PIL，无 numpy）渲染一个「玩具机器人」（7 个彩色盒子 + 天线），
输出 1024×1024 PNG 到 `assets/`（提交进仓库，供 `image_url` 公网访问）：

| 文件 | 内容 |
|---|---|
| `front.png` | 正视图，浅灰棚拍背景 |
| `front_bg.png` | 同一物体，杂乱彩色背景（步骤 6 用） |
| `left.png` / `right.png` / `top.png` | 左/右/俯视图，浅灰背景 |

```bash
python3 make-inputs.py            # 需要 Pillow
```

## 步骤与积分

| 脚本 | 内容 | 积分（按文档单价估算） |
|---|---|---|
| `01-probe-boundaries.mjs` | 免费边界探测：错 Key、prompt+image、LowPoly、face_count=500、style+图、ao_strength+单图、未知 model | 0（预期被拒） |
| `02-geometry-single.mjs` | 单图 Geometry，face_count=50000，`result_format=fbx` | 25 |
| `03-inspect-glb.mjs` | 解析 local `.glb`：extensionsUsed/Required、Draco/BasisU/meshopt、mesh/材质/贴图计数 | 0 |
| `04-multiview.mjs` | 多视图接受矩阵（base64 → base64+URL → 全 URL），只在一个配置被接受时计费一次；`--attempts A\|B\|C` 只跑单个配置 | 45 / 每个被接受的任务 |
| `04b-compare-jobs.mjs` | 重查两个已完成的多视图任务（免费）+ 下载 + glb 结构/bbox/轮廓 IoU 对比 | 0 |
| `05-component.mjs` | 组件拆分：步骤 2 的 fbx URL 原样喂 `hy-3d-component`；被拒则 `hy-3d-format` 转 fbx 再喂 | 30（+5 若走 format） |
| `06-normal-textured.mjs` | 单图 Normal（几何+纹理），face_count=200000，`enable_pbr`，`tex_res=2k`，带背景图 | 55 |
| `07-query-edge.mjs` | 不存在 id / 非法 id / 已完成 id 重复查询 / 跨模型查询 / 429 Retry-After 汇总 | 0 |
| `10-cutout.mjs` | AI 抠图 `/v1/wand/tool/image-cutout`（POST 提交 + GET 轮询）：带背景图 × lite/flash、纯透明底图、6000×4000 JPEG | 0 积分（按 tokens 计费 0.009–0.16 元/张） |
| `10b-analyze-cutout.py` | 抠图结果 PNG 分析：IHDR color type、alpha 直方图（透明/半透明占比）、与输入尺寸比对 | 0 |
| `11-format.mjs` | `hy-3d-format` glb→FBX（5 积分）再把产物喂 `hy-3d-component`（30 积分），校验 `data` 字段名是 `type` 还是 `format` | 35 |
| `12-cross-query.mjs` | 用错误 `model` 查任务 id 的报错形态矩阵（免费） | 0 |

顺序：`make-inputs.py` → 提交并推送 `assets/` → `01` → `02` → `03` → `04` → `06` → `05` → `07`
（`05` 的 format 兜底需要一个 glb，故排在 `06` 之后；`05` 本身仍先尝试步骤 2 的 fbx）。

## 运行

```bash
cd spike/3d
node 01-probe-boundaries.mjs

# 多视图需要公网可访问的资产 URL：用已推送提交的 SHA 生成 raw.githubusercontent.com 链接
SPIKE_ASSET_SHA=$(git rev-parse HEAD) node 04-multiview.mjs
# 或指定别的前缀：SPIKE_ASSET_BASE=https://cdn.example.com/lumina-spike

node 02-geometry-single.mjs
node 03-inspect-glb.mjs
node 06-normal-textured.mjs
node 05-component.mjs
node 07-query-edge.mjs
```

产物落在 `out/`：

```
out/records/       每个请求一份 JSON（请求体截断 + HTTP 状态 + 完整响应 + 耗时）；轮询单独记录 attempts[]
out/costs.json     计费累计（按文档单价）
out/02|04|05|06/   模型与预览图下载、result.json 汇总
out/03/inspect.json 所有 glb 的结构检查结果
```

## 计费备注

单价取自 1823 文档（`/document/product/1823/130055`）：单图生几何 25、多图生几何 45、
单图几何+纹理 55、多图几何+纹理 75、Component 30（`enable_post_process` 再 +20）、Format 5。
参数校验失败（非 2xx）与生成失败不扣分。`out/costs.json` 只记录脚本**实际创建成功的任务**。

## 实测已推翻了哪些文档描述

这些在 `lib.mjs` / 各步骤脚本里已按实测行为处理，改脚本前先读：

1. **参数错误是 HTTP 200**：`{id:"", status:"failed", error:{message,type,code}}`。判断任务是否创建成功用
   `isJobCreated(res)`（`res.json.id` 非空且无 `error`），不要用 `res.ok`。
2. **`result_format` / `format` 必须大写**：`"FBX"` 通过，`"fbx"` 被拒
   （`InvalidParameterValue.InvalidResultFormat`）。
3. **`result_format=FBX` 是叠加**：`data` 仍然返回 glb + fbx 两条，共用一张 preview。
4. **`generate_type=LowPoly` 与 `ao_strength`+单图 不会被拒**：会被真的创建成任务（`ao_strength` 那个
   已完成并计费 55，`LowPoly` 那个永久 `queued`）。用这些做「免费探测」会花钱。
5. **并发上限 3 表现为 HTTP 200 + `RequestLimitExceeded.JobNumExceed`**，不是 429；组件/format 并发为 1。
6. **免费额度按模型独立**：`hy-3d-3.6` 用尽后提交返回 `402 / 401008`（且额度检查先于参数校验），
   同时 `hy-3d-component` 仍可提交。额度用尽后只能先开控制台后付费。
7. **组件拆分的 `data` 每条只有 `{type,url}`**（没有 `preview_image_url`），部件数 = `data.length`，
   文件名 `_part_0…_part_N`；部件为白模（无 materials/textures）。
8. **`query` 的 `created_at`/`completed_at` 不可信**：未完成任务里等于本次查询时间。
9. 用错误的 `model` 查任务 id 会得到 `FailedOperation.ServerError 算法服务异常`（不是 JobNotFound）。
10. **多视图可以全用 base64**：`image_base64` + `multi_view_images[{view_type, view_image_base64}]` 实测被接受
    （25/45 计费档按是否多图区分，Geometry 多图只回 1 条 glb，预览 1024²）。文档只写了 `view_image_url`，
    但 `view_image_base64` 同样可用；正视图**不必**是 URL。对照脚本 `04b-compare-jobs.mjs`。
11. 预览图尺寸不固定（单图 2048²、多图 1024²），UI 不要写死分辨率/格式。
12. **AI 抠图当前对该租户未开通**：`/v1/wand/tool/image-cutout` 两个档位都返回 `402 / 401007`（服务无可用免费体验额度）。
    额度检查先于图片解析，所以拿不到任何「图片过大」类校验错误；需控制台开后付费才能实测。
13. **`hy-3d-format` 的 `data[]` 字段名是 `type`**（文档结构表写 `format` 是错的），无 `preview_image_url`，
    1 个 glb→fbx 约 11 s / 2 次轮询；它产出的 fbx 与 3.6 `result_format=FBX` 的产物等价（同尺寸），
    两条链路都能喂 `hy-3d-component`（7 部件结果一致）。
14. **query 不做任务归属校验**：用别的模型查真实 id → `ServerError/算法服务异常`（不是 JobNotFound），
    且「任务不存在」有两个码：3.6 是 `FailedOperation.JobNotFound`，component/format 是 `FailedOperation.JobNotExist`。

完整实测报告：`../../.reports/S0.md`（`.reports/` 已 gitignore）。
