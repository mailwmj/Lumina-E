# 画布平移提速 10 倍（L8）

## 用户诉求与终态

- 用户（2026-12-08，macOS 应用内）：手型工具下在画布空白处按住左键拖动（平移），节点跟着移动时一顿一顿；怀疑与 3D 节点有关。目标提速 10 倍。
- 终态：同一画布（截图同款：9 个 2K 图片结果节点、3 个图片编辑节点、1 个 3D 生成节点、约 16 条虚线连线、网格开、一个图片节点被选中且显示浮动工具条）平移时连续不掉帧；起手第一帧和松手后不出现长任务；用户在 Mac 上手感验收通过。
- 不在范围：拖节点、缩放（L7 已处理，只要求不退化）；节点内容、外观与交互的任何改变（下文「不变的行为」）。

## 定稿（2026-12-08，R-L8 评审 + L8a 数据后）

- **主战场是 WebKit**（macOS WKWebView 同内核）：L8a WebKit WPE F1 选中态平移帧间隔 p50 41.5 / p95 115ms，240 帧全部掉帧；Chromium SwiftShader 已经 3.67 / 10.33ms、0 掉帧，低于 React Flow 地板（5.97ms），Chromium 只要求不退化。
- **10 倍不可达**：WebKit 地板（最简受控 ReactFlow，无网格/边/图片）也只有 16 / 17ms = 基线 2.59× / 6.74×，帧间隔受 60Hz 封顶。目标改为「逼近地板」：见 L8b 验收。
- **确认的开销**（WebKit，基线 41.5 / 115，出程 108 / 回程 36）：网格层（`no-grid` 20.5 / 101，出程 24，掉帧 240→120）；边层（`no-edges` 34 / 59）；选中态本身（`--pan-select none` 28.5 / 36，且不是工具条 `no-toolbar` 35 / 114、不是选中辉光 `no-selected-shadow` 37 / 127）。
- **推翻**：P1（去掉 viewport `will-change` 更糟，常驻无收益 → 保持现状）、P3（平移中无原图换源，src 变化只是 320px overscan 进出）、P8（边动画已暂停）、P9（网格与 viewport 0 错位）、3D 节点特异性（`no-3d` 的收益来自它带的 4 条边）。
- **不做**：P4 工具条（只降 p50 16%，p95 不变，且评审指出卸载会打断菜单状态）、拖连线平移改单次手势（每帧 start/end 但实测不慢：WebKit 27 / 31），两者记入 tracker 建议。
- L8b 只做：网格层降本、选中态开销定位与消除、边层降本；静止外观必须不变，每项以 WebKit bench 数据决定去留。

## 已知事实（来自 L7 与代码阅读）

- L7（v0.2.69）只测了拖节点与缩放，bench 没有「拖空白平移」场景；`--jitter-case after-pan-*` 只把平移当触发源。
- L7a/L7c 结论：GPU 光栅的 Chromium 里几乎不卡；卡顿出现在**软件光栅**路径（SwiftShader；macOS WKWebView 的图层内容由 CPU 绘制，属同类）。度量以「每帧主线程 + 非主线程光栅/合成」为准。
- 3D 节点在画布上不跑 WebGL（`useModel3dScene` 只在 `Model3DViewerModal` 里用）；`Model3DViewStrip.tsx:206`、`ImageReferencePromptInput.tsx:862` 的缩略图走预览图。3D 节点疑点只剩「DOM 多、样式重」，由 A/B 探针回答。
- 平移的每帧路径：d3-zoom → React Flow store `transform` → `.react-flow__viewport` 的 `transform`；`CanvasGridBackground.tsx:99` 订阅 store 直接写网格层 `transform`；`NodeToolbar`（`NodeActionToolbar.tsx:599`、`MultiSelectionActionToolbar.tsx:174`、`GenerationRecordPopover.tsx:47`）随 `transform` 每帧重渲定位；`MultiSelectionConnector.tsx:48`、`StoryboardGenNode.tsx:583` 只订阅 zoom。
- 平移起止的一次性工作：`Canvas.tsx:1121` `handleMoveStart` 置 `moving`、清空 `requestedOriginalNodeIds`（已显示原图的节点会换回预览）；`useCanvasInteractionClass.ts` 给容器加 `canvas-interacting canvas-viewport-moving`，`index.css:432` 使 `.react-flow__viewport` 在平移期间 `will-change: transform`（起手提升合成层、松手撤层，两次整层重绘）；`Canvas.tsx:1095` `handleMoveEnd` 写 `currentViewport`、按停稳延迟重新请求原图（2K 解码）、`saveCurrentProjectViewport` 持久化。

## 度量

- **场景 PAN（新增 `--scenario pan`）**：F1 夹具，DPR 2，网格开，交互模式 `pan`，选中 `result-1`（浮动工具条可见，截图同款）。从空白处按下左键，按 rAF 每帧 1 次 pointermove，120 步、步长 8px、斜向（先右下后左上回到原位，使屏外节点进出视口），松手后再记录 1.5s。先预热 1 次。
- **主指标**：平移输入帧每帧耗时 = 主线程（script/style/layout/paint/composite）+ 非主线程光栅/合成，p50/p95；**起手帧**与**松手后 1.5s 内最长任务**单列；掉帧数（帧间隔 > 20ms）。
- **引擎与光栅**：Chromium SwiftShader（`--gpu off`，主战场）、Chromium GPU（不退化）、WebKit WPE（L7c 的解包 + `LD_PRELOAD` 方法；WebKit 无 CDP，只有帧间隔 p50/p95、掉帧、longtask）。
- **地板**：`--floor` 的最简受控 `<ReactFlow>` 跑同一平移，得出 React Flow 自身下限。
- **达标（10 倍）**：SwiftShader F1 PAN 的每帧 p50、p95，以及起手帧、松手后最长任务，四项都 ≤ 基线 1/10；0 掉帧。若地板 > 基线/10，10 倍不可达：如实报告可达倍数与剩余开销归属，不为凑数改行为。WebKit 帧间隔受刷新率封顶（16.7ms），WebKit 的目标是 0 掉帧、帧间隔 p95 ≤ 20ms，不按倍数计。GPU 各场景不劣于基线 +10%。L7 的拖节点、缩放场景不劣于 v0.2.69 +10%。
- **变体**：F1 不选中节点；F1 去掉 3D 节点（回答用户疑问）；F1 先放大到触发原图再平移（原图已加载态）；F2（150 节点，虚拟化开）4× 降速。

## 待验证的每帧开销（L8a 用数据确认或推翻；不做数据无法证明有收益的改动）

| # | 位置 | 怀疑 | 方向（数据确认后才做） |
|---|---|---|---|
| P1 | `index.css:432` + `useCanvasInteractionClass.ts` | 平移起手给 viewport 加 `will-change` → 提升合成层整层光栅；松手撤层再整层重绘 | 纯平移（缩放比例不变）不切换图层：例如 viewport 常驻合成层，只在缩放停稳时按新比例重光栅一次；或平移不加 `will-change`。以起手帧/松手帧与 CDP `LayerTree` 内存定 |
| P2 | 平移中新进入视口的区域 | 软件光栅下新露出的瓦片要绘制 2K 图、阴影、虚线 SVG | 依 trace 的 RasterTask 归属定（图片降采样、`box-shadow`、`backdrop-filter`、边层） |
| P3 | `Canvas.tsx:1121-1124`、`:1095-1105` | 每次平移起手清空原图请求（原图→预览换源），松手停稳后再换回原图（2K 解码）；连续平移就来回翻 | 纯平移不清空原图请求，只在缩放起手清空；松手只为新进入视口的节点补请求 |
| P4 | `NodeActionToolbar.tsx:599` 等 `NodeToolbar` | 选中节点的浮动工具条每帧随 `transform` 重渲并改 `left/top` 触发重排 | 若占比显著：平移中隐藏工具条、松手 120ms 淡入（与拖节点时的既有行为一致，`af91de8`） |
| P5 | `Canvas.tsx:1095-1115` | 松手：`setViewportState` 引起的根组件重渲、视口持久化（项目序列化/IPC）、原图重新请求 | 量化松手后 1.5s 内最长任务并拆分归属 |
| P6 | `CanvasGridBackground.tsx:99` | 网格层每帧走 `transform`；平移跨越网格周期时是否触发重绘 | 由 `layer-probe` 的网格层 `paintCount` 判定 |
| P7 | `Model3DGenNode.tsx`、`Model3DViewStrip.tsx` | 3D 生成节点 DOM 与样式重（用户怀疑） | 去掉 3D 节点的 A/B；若有显著占比，定位到具体元素/样式 |
| P8 | `index.css:441-444` 边流动动画 | 平移中已 `animation-play-state: paused`；核实边层是否仍重绘 | 依 trace |
| P9 | 网格层与 viewport 是两条更新路径 | 网格（store 订阅直写）与节点层（React 渲染）是否同帧，避免「节点相对网格一顿一顿」的视觉错位 | 逐帧比对两者的平移量；错位则统一到同一更新路径 |

## 不变的行为（必须有测试守住）

- 手型模式左键拖空白平移；选择模式按住空格平移；选择模式左键框选；滚轮/捏合缩放；缩放停稳后画面清晰（L7c 的停稳像素比对方法）。
- 缩放放大停稳后对焦节点加载原图；平移后新进入视口且满足条件的节点加载原图；不对不需要的节点请求原图。
- 松手后视口持久化（`currentProject.viewport` 与 store 一致）；浮动工具条松手后恢复；选中边流动动画恢复且不跳相位；平移后网格与节点对齐（停稳像素比对）；屏外节点平移进入视口后完整显示，不留空白瓦片。
- L7 的全部不变项（对齐吸附、Alt 复制、多选拖拽、一次拖拽一条撤销、3 种连线路由）。

## 分工与顺序

1. **L8a 基线与归因**（pi `tb-ds/deepseek-flash`，bench-only，不改 `src/`）：加 PAN 场景与变体、地板、探针；三种引擎/光栅测基线；按 P1–P9 给出每帧与起止开销归属，逐条确认或推翻。
2. **R-L8 方案评审**（agy `gemini-4-neon` high，只读）：与 L8a 并行，评审度量口径、10 倍判据、P1–P9 改法与不变行为清单的漏洞。
3. **L8b 实现**（agy `gemini-4-neon` high）：lead 按 L8a 数据与评审意见定稿后派发；逐项改、每项跑 bench 记录增益。
4. **L8c 独立验收**（pi `tb-ds/deepseek-flash` 新会话）：不看 L8b 过程，按本文度量复测 + 不变行为清单 + `npm run verify`；同一提交另开 pi 新会话做只读代码评审，两者并行。
5. 用户在 Mac 上用分支测试包做手感验收后合并。

## 验收结果（2026-12-09，L8c 对 `18e4b3d` 独立复测）

结论 **BLOCK**（两条硬指标未达），但外观、行为、工程全部通过、无功能回归；用户决定按「现在就发版」合并发布 v0.2.70，未达标项与建议转入 `docs/agents/tracker.md` 携带的建议。

- **WebKit F1 选中态平移（主战场）**：帧间隔 p50 36 → 29ms（三轮 29 / 27.5 / 34，目标 ≤22 未达）、p95 139 → 38ms（≤40 达标）、掉帧 240 → 240/241（目标 ≤120 未达）。旁证：F1 不选中 37/46 → 26/33、F3 28/32 → 22/25、edge 起手 27/32 → 25/29，均优于基线。
- **剩余开销归属**：地板 18.5 + 网格 10.5 + 边 3 + 选中态 3（单项移除收益，互有重叠）。网格层已从 ~21ms 降到 ~10.5ms，仍是最大单项；CSS 级改动在此到顶。
- **Chromium**：pan / drag / F2 全在 +10% 内且 0 掉帧（F2 的 3 帧双侧一致，pre-existing）；zoom in-settle p50 +16% / +20%（绝对 +0.2ms）、第 2 轮 p95 +29% 越线。
- **静止外观**：非网格区 10/10 组合 0 像素差；网格区只有预乘透明度导致的 8bit 取整差（≤3/255），相位偏差 ≤0.22 CSS px。
- **平移中途**：网格与 viewport 逐帧失配 0，截图无空白/错位条带。
- **行为**：手型与空格平移、框选与层叠、拖节点与对齐吸附、多选、一次拖拽一条撤销、拉线与句柄 hover、工具条与右键菜单命中、缩放往返停稳、边流动动画相位、亮暗主题网格颜色全部一致；纯平移松手不再重设网格样式（本卡目标），缩放结束仍重设。
- **工程**：`npm run verify` 通过（159 文件 / 943 用例）、`npx vite build` + `check:white-label` 0 命中、`src/` 非测试改动 28 行。

遗留：网格层继续降本只剩「平移期间不重绘点阵」（单瓦片位图/纯色）或复用已光栅化的整层，都会改动外观，需单开卡片 + 用户决策；卡片判据 p50 ≤22ms 与「掉帧 ≤120/240」在 1600×1000@DPR2 下互斥（p50 >20ms 必然全帧计掉），后续改按 >33ms 帧数或写明 p50 <20ms。
