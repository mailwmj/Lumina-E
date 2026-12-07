# 设计与交互规范（Design）

> 令牌数值见 [src/index.css](../src/index.css) 与 [tailwind.config.js](../tailwind.config.js)；i18n、图标库、文件规模等可机检规则由 `npm run verify` 执行。这里只写检查覆盖不到的判断。

## 视觉

- 高密度桌面工作台：中性克制（锌灰/黑/白，不用渐变或高饱和大底色）、紧凑（常规控件 32–40px，节点内芯片 24px）、画布优先（悬浮控件按需显示）。
- 颜色语义不混用：`--accent` 只表示确认、激活、选中，不铺大面积背景；`--edge` 只用于连线与端口；`danger`/`warning`/`success` 只表示对应状态。
- 圆角沿用令牌（控件 8px，面板/菜单/节点 10px，悬浮工具条与圆形图标按钮全圆角），不随意放大。
- 动效用 `--ui-ease-out`，面板 130–180ms；不用弹簧或长时间装饰动画。
- 无文字图标按钮必须有 Tooltip 与可访问名称；避免不必要的次级说明与重复标签，让布局说明意图。

## 组件与交互

- 基础控件复用 [src/components/ui/](../src/components/ui/)（primitives、Tooltip），不另造按钮/弹窗或散落硬编码样式。
- 节点悬浮工具条走 `nodeToolbarConfig.ts` 的跟随定位，不用 `left/translate` 覆盖；`SelectedNodeOverlay` 只放轻量通用覆盖层，核心输入区内聚在节点组件本体。
- 节点状态：错误/需重查用 `resolveNodeStatusSurfaceClass`，生成中用 `NodeProgressOverlay`，底部截断错误用 `NodeInlineError`。
- 设置项改动即时写入 store（无保存按钮）；文本输入用 `SettingsTextInput` / `SettingsTextArea`（失焦/回车/卸载时提交）。
- 画布快捷键必须避开 `input` / `textarea` / `contentEditable` 焦点。
- 文案：动态值用插值，数量用 i18next 复数规则（`_one`/`_other`），数字与时间先格式化再传参。界面改动按任务要求截图核对明暗主题与中英文（无 raw key、无截断）。
