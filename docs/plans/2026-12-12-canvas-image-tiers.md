# 画布图片多档分辨率（L9）

## 用户诉求与终态

- 用户（2026-12-11）：画布放大图片节点时图片不变清晰，仍是缩略图；要求「缩放显示清晰图，又不影响性能」。
- 终态：任何缩放下，可见图片以「不低于屏幕所需像素」的最小一档显示；缩小看全局时只解码小图；同屏多张放大时都清晰；解码内存有上限，与图片张数无关。
- 不在范围：分镜节点帧（`storyboardNode` 的 frames）、3D/视频节点、查看器（双击大图）、项目文件回收（`prune_unreferenced_images` 另有待办）。

## 现状与数据（2026-12-11，`.reports/imgmem/REPORT.md`，Chromium DPR 2）

- 两档：`previewImageUrl`（长边 1024，仅原图 > 2048 或 > 4MB 时生成，否则等于原图）与原图（`referenceImageUrl || imageUrl`，≤ 4096 / 16MP）。停稳 180ms 后，屏幕物理像素长边 ≥ 768 且可见面积 ≥ 25% 的图，**最多 1 张**换原图。
- Q1 缩小看全局（60 张 2000²，每张 207 物理像素，软件光栅）：无预览 919 MiB / 载入解码 2185ms / 松手冻结 ~700ms；1024 预览 601 MiB / 1078ms；512 预览 308 MiB / 209ms / 无长任务。GPU 光栅下内存差缩至 427 vs 219 MiB，解码 CPU 差距不变。
- Q2 同屏 3 张各 1258 物理像素：只有光标下 1 张是原图，另 2 张为 512 预览放大 2.46×。换一张 2048 原图成本：预解码 41–45ms、RSS +10 MiB。
- 另：节点放大到超出视口后可见比例 < 25%，原图被撤回预览（「越放大越糊」），由本方案的按需分配一并消除。

## 方案

### 档位（Rust 生成，L9a）

- 档位边长 `512 / 1024 / 2048`，外加顶档 = `referenceImageUrl || imageUrl`。
- 只生成有意义的档：源长边 > `T × 1.25` 才生成档 `T`。例：源 2000 → 512、1024、顶档 2000；源 600 → 只有顶档；源 5000 → 512、1024、2048、顶档（参考图 4096 级）。
- 逐级缩小（2048 从源缩，1024 从 2048 缩，512 从 1024 缩），沿用 `encode_image_at_dimensions` 的快速缩放；有透明通道存 PNG，否则 JPEG q88；用 `persist_image_bytes` 写入项目目录。
- 复用已有预览：传入的 `previewImageUrl` 若与源不同且长边落在 `(768, 1024]`，直接作为 1024 档，不再编码。
- 新节点与旧节点统一由现有的后台补齐（`useCanvasImagePreviewBackfill`）在空闲时生成并写入节点数据 `displayTiers`；档位生成失败时同一任务最多尝试三次（700 ms / 1400 ms 退避），不阻塞其它任务。不改任何生成/导入入口，`previewImageUrl` 语义不变。

### 数据接口（已在基础分支提交，`canvasNodes.ts`）

```ts
interface CanvasImageDisplayTier { edge: number; url: string; width: number; height: number }
interface CanvasImageDisplayTiers { source: string; tiers: CanvasImageDisplayTier[] } // 升序，末项为顶档
// NodeImageData.displayTiers?: CanvasImageDisplayTiers | null
```

- `source` 记录生成时的 `imageUrl`；与当前 `imageUrl` 不同（如去除背景原地替换）即视为失效，渲染回退、补齐重新生成。
- Rust 命令：`create_image_display_tiers(source, reusePreview?, projectId?) -> { tiers: [{ edge, path, width, height }], topWidth, topHeight }`，`tiers` 只含缩小档；前端补齐时追加顶档 `{ edge: max(topWidth, topHeight), url: referenceImageUrl || imageUrl, width: topWidth, height: topHeight }`。顶档尺寸 = 参考图策略的目标尺寸（需要参考图时）或源尺寸。

### 渲染分配（前端，L9b）

- 档位梯：有效 `displayTiers` 用其 `tiers`；否则回退 `[预览(视作 1024，尺寸未知), 顶档(视作满足任何需求)]`，两者相同则只有一档。
- 停稳后（沿用 180ms 与现有触发点：移动结束、拖拽/缩放节点结束、节点数据变化）对**视口内**图片节点计算：
  - 需求 = 节点内图片（`object-contain` 后）长边 × zoom × DPR，上限为顶档长边。
  - 理想档 = 第一档满足 `edge ≥ 需求`，否则顶档（不允许放大显示；内存由预算兜底。2026-12-12 由 1.25 容差改定，因 1.25 会让 1024 档覆盖到 1280 物理像素，与 Q2 验收冲突）。
  - 优先级：缩放点下的节点（或刚缩放大小的节点）> 离缩放点/视口中心近 > 屏幕面积大。
  - 预算：全部可见节点先占最低档；再按优先级逐个升到理想档，超出预算则取预算内能升到的最高档。成本 = 档位像素数（档位尺寸未知时按 `edge²`；回退顶档用已加载图或元数据的实际像素，否则按 16MP）。预算 `CANVAS_IMAGE_DECODE_BUDGET_PIXELS = 32_000_000`（约 128MB RGBA）。
- 桌面端停稳后，只为确实需要升档但还没有尺寸的旧顶档按优先级分批读取本地图片头（每批最多 4 张，不解码像素，也不下载远程图）。读尺寸期间保留预览，回传后按当时视口补算；同一项目内复用读数，无法读取时继续用原 16MP 估算。最低档无需等待探测，多档图不走这条路径。
- 视口外节点不分配，显示最低档（现有 IntersectionObserver 仍在 320px 外卸载 src）。
- 交互中（平移/缩放/拖拽）不改分配；不再在移动开始时清空。全局交互状态结束时重新排期；若分配时用到了估算值，对应图片加载完成后再合并补算一次。
- 换档：目标档先经解码队列预解码，完成后才换 `src`，期间保持当前图；目标变化时取消旧任务。降档同样先预解码。
- store 改为 `{ isInteractionActive, displayUrlByNodeId }`，删除 `focusedNodeId / retainedOriginalNodeIds / requestedOriginalNodeIds / isOriginalImageMode` 及相关动作；bench `getImageQuality()` 与 `--pan-originals` 检查同步改为读新状态。

## 卡片

| 卡 | 内容 | 执行 | 依赖 |
|---|---|---|---|
| L9a | Rust 档位命令 + TS 封装 + 后台补齐写 `displayTiers` | pi DeepSeek | 基础分支 |
| L9b | 渲染分配策略、store、`useCanvasNodeImageSource`、Canvas 接线、bench 接口 | Gemini 4 Neon | 基础分支（与 L9a 并行） |
| L9c | 合并后独立评审 + 复测 Q1/Q2/S3 与 L7/L8 不退化 | pi DeepSeek | L9a、L9b 合入基础分支 |

## 验收（L9c 以此判定）

- Q1：60 张 2000² 全局视图（有 `displayTiers`），页面渲染进程 RSS ≤ 512 预览组（308 MiB）+10%，平移窗口解码 CPU ≤ 512 预览组 2×，无 > 100ms 长任务。
- Q2：同屏 3 张各 ≥ 1200 物理像素，3/3 显示 ≥ 2048 档或顶档。
- S3：单张放大到 zoom 5 且超出视口，显示顶档。
- WebKit 桌面窗口：将 3:4 的细线测试图连到生图节点，保持「引用图片」编号可见，放大到图片约 722 × 965 CSS 像素。停稳后截取窗口，与同一档图片在画布外同尺寸直显对比，检查细线、文字和连线清晰度。仅检查 `naturalWidth` 或无头截图会漏掉合成时的模糊。
  - 节点角标用半透明深色底，避免 `backdrop-filter` 让 WebKit 把整个缩放视口按低分辨率合成。2026-12-13 在 WebKitGTK 复测，DPR 1 下黑白竖线的灰度标准差从 70 恢复到直显的 104，DPR 2 下节点和直显均为 116。
- 无 `displayTiers` 的旧节点：行为不劣于现状（预览 → 按需顶档）。
- L7 缩放、L8 平移 bench 不劣于 v0.2.70 +10%；`npm run verify`、`cargo test` 通过。
