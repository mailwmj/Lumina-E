# 设计与交互规范（Design）

> 本规范整合视觉 Token、组件与动效约束、画布节点交互原则及国际化（i18n）规范，适用于所有前端 UI 卡片。

## 1. 视觉方向与 Design Token

Lumina-E 是高密度桌面视觉工作台，视觉遵循：**中性克制**（锌灰/黑/白为主，不用渐变或高饱和大底色）、**紧凑工具化**（常规控件 `32–40px`，节点内高频芯片 `24px`）、**颜色语义严格分离**、**画布优先**（悬浮按需显示）。

### 1.1 核心语义色彩（定义于 [src/index.css](../src/index.css) 与 [tailwind.config.js](../tailwind.config.js)）

| Token | 浅色 | 深色 | 语义与禁区 |
|---|---|---|---|
| `--bg` / `--canvas-bg` | `#F4F4F5` | `#0A0A0B` / `#030303` | 页面背景与无限画布背景 |
| `--surface` / `--ui-surface-elevated` | `#FFFFFF` | `#18181B` / `#202024` | 面板、节点外层、浮层与菜单 |
| `--ui-surface-field` | `#FAFAFA` | `#111113` | 输入框、筛选器、chip |
| `--border` / `--ui-border-soft` / `--ui-border-strong` | `#E4E4E7` / 10% / 17% | `#2D2D32` / 10% / 17% | 分割线与不同强度的中性描边 |
| `--text` / `--text-muted` | `#18181B` / `#71717A` | `#FAFAFA` / `#A1A1AA` | 主文本与次级信息 |
| `--accent`（默认 `#9DE500`） | 可配主色 + 自动前景 | 同左 | **仅用于确认、激活与选中**，不可铺大面积背景 |
| `--edge` | `#7C3AED` | `#8B5CF6` | **仅用于连线与连接端口**，不可用作普通按钮或品牌色 |
| `--danger-rgb` / `--warning-rgb` / `--success-rgb` | 600/700 阶 | 400 阶 | 仅用于错误、警告与成功态，不与 `--accent`/`--edge` 混用 |

### 1.2 字体、尺寸、圆角与动效

- **字体栈**：UI 使用 `Geist Variable` + 中文字体回退（macOS 优先 `PingFang SC`）；参数与数值使用 `Geist Mono Variable` 等宽字体。
- **尺寸**：标题栏 `40px`；常规按钮 `40px`；工具栏小按钮 `32px`；节点底部控制条 `32px`（内部 chip/主按钮 `24px` 高、`11px` 字号）；添加节点菜单项 `44px`、右键菜单 `40px`、下载菜单 `36px`。
- **圆角**：控件 `--ui-radius-control: 8px`；面板/菜单/弹窗/节点 `--ui-radius-panel` / `--node-radius: 10px`；紧凑选择器 `6px`/`4px`；悬浮工具条与圆形图标按钮 `9999px`（不随意放大常规控件圆角）。
- **图标与文案**：使用 Hugeicons 线性图标（常规 `16px`，节点紧凑区 `12px`）；无文字图标按钮必须带 Tooltip 与可访问名称。**避免不必要的次级说明文字与重复标签，让布局本身说明意图。**
- **动效**：统一使用 `--ui-ease-out`（`cubic-bezier(0.2, 0.8, 0.2, 1)`），面板入/退 `130–180ms`，对话框 `180ms`；禁用弹簧或长时间装饰动画。

## 2. 组件复用与画布交互约束

- **基础原语**：统一复用 [primitives.tsx](../src/components/ui/primitives.tsx)、[Tooltip.tsx](../src/components/ui/Tooltip.tsx) 与主题 Token，禁止散落硬编码样式或重新造一套基础按钮/弹窗。
- **节点控制条与工具条**：
  - 节点底部控制条尺寸与样式统一从 [nodeControlStyles.ts](../src/features/canvas/ui/nodeControlStyles.ts) 引用，禁止各节点单独定义尺寸体系。
  - 节点悬浮工具条统一使用 [nodeToolbarConfig.ts](../src/features/canvas/ui/nodeToolbarConfig.ts)（居中于节点上方 `16px`），禁止用 `left/translate` 覆盖跟随逻辑，须保证拖拽同步且多尺寸下居中。
  - `SelectedNodeOverlay` 仅承载轻量通用覆盖层；核心输入区须内聚在节点组件本体（如 `ImageEditNode`）。
- **节点状态与错误反馈**：错误/需重查使用 `resolveNodeStatusSurfaceClass`（`danger`/`warning` + 10% 底色）；生成中用 `NodeProgressOverlay`；底部截断错误统一使用 `NodeInlineError`。
- **设置页即时提交**：设置项改动即时写入 store（无保存按钮）；文本输入统一使用 `SettingsTextInput` / `SettingsTextArea`（失焦/回车/卸载时提交），避免 store trim 逻辑打断逐键输入。
- **快捷键避让**：画布快捷键（`V` 选择、`H` 平移、`Space` 临时平移、`Cmd/Ctrl+C/V/Z/G`、`Delete/Backspace`）必须避开 `input` / `textarea` / `contentEditable` 焦点状态。
- **画布产品交互契约**：
  - 连线即显式引用，多输入有序且可调序；未连线与文本注释（`textAnnotation`）绝不带入生成；上游改动不自动触发运行。
  - 文本节点有非空生成结果时向下游提供结果（可手改，删空则回退上游+本地输入）；再次生成重读上游与本地输入。
  - 节点与批处理输出始终新建节点放于来源右侧、不覆盖原节点；批量出图尽量同批成块放置。例外：「去除背景」原地替换该图片节点的图（一步可撤销），不新建节点、不改连线。

## 3. 国际化（i18n）规范

- **入口与语言包**：[src/i18n/index.ts](../src/i18n/index.ts)、[zh.json](../src/i18n/locales/zh.json)、[en.json](../src/i18n/locales/en.json)。
- **强制规则**：
  1. 组件统一用 `useTranslation()` + `t('key.path')`，禁止硬编码中英文界面文案（也不得在 `t()` 中写 fallback 字面量）。
  2. Key 采用稳定模块化层级（如 `project.title`、`node.menu.uploadImage`、`common.save`、`agent.*`），严禁把中文句子作为 key。
  3. 新增文案时必须同步补齐 `zh.json` 与 `en.json`；动态值用插值 `t('...', { count })`，数量使用 i18next 复数规则，数字/时间先格式化再传参。
  4. 验收最低标准：中英文切换不泄露 raw key、无截断、明暗主题均清晰可读。
