# 网页画布

在仓库根执行 `npm run build:web`，把 `dist-web/` 的内容挂到 Pic Agent 同源的 `/studio/`。登录、返回工作台与 API 分别使用站点的 `/login`、`/`、`/api`。本地把 `PIC_AGENT_ORIGIN` 设为本地 API 的源地址，再运行 `npm run dev:web`，访问 `http://127.0.0.1:55630/studio/`。只代理 `/api`，联调登录跳转时从 Pic Agent 入口进入。未配置变量时可以用测试服务拦截同源请求。

Vite 的 `web` 模式把应用入口切到 `src/platform/web/Studio.tsx`，把 Tauri 导入切到同目录的适配模块。默认构建沿用桌面入口和原生 IPC。界面分支从 `@/platform/runtime` 导入 `isDesktop()` 和 `supportsCommand(name)`。网页的 `isTauri()` 返回 true，只表示可以经过命令分发。窗口、更新、日志、外部代理等副作用必须限定在桌面入口或用 `isDesktop()` 守住。共享代码不要直接导入网页目录。

## 增加命令

1. 在现有命令封装里用字符串字面量调用 `invoke`。可传对象或二进制，第三参的 `headers` 会原样交给处理函数。
2. 在 `src/platform/web/commands/` 对应组的对象中登记同名属性。值为实现函数或 `'desktopOnly'`，分卡过渡期可用 `'pending'`。每个组用 `as const`，新分组须在 `commands.ts` 展开。实现签名见 `Handler`，返回现有调用方约定的结果。为不可用命令关闭入口和副作用。插件导出另在同名适配模块处理。
3. 访问画布接口用 `canvasRequest<T>('/projects', options)`，路径相对 `/api/canvas`。JSON 请求自己序列化并设置类型，上传传 FormData，二进制读取用 `{ responseType: 'blob' }`。捕获 `CanvasError` 后按 `kind`、`status`、`apiCode` 区分失败，展示用现有 ManagedError 翻译。由请求层固定身份和处理 401。用 `webSession.subscribe((next, prev) => ...)` 观察锁定和恢复，只有 `ready` 可请求，`changed` 必须整页重载。个人缓存须等首个会话确认后再按企业和用户读取。
4. 添加相关测试，运行 `npm run check:web-commands`。检查器会报告未登记、多余、动态命令和待实现清单。`npm run verify` 包含此检查。CI 分别构建桌面和网页并对白标进行检查。

测试中用 `new FakeCanvas()`（`tests/web/fakeCanvas.ts`），Vitest 注入 `vi.stubGlobal('fetch', api.fetch)`，Playwright 用 `await page.route('**/api/**', api.route)`，多个标签页共用一个实例。可用 `api.next('GET /projects', {status: 503})` 或 `const gate = api.hold('PUT /projects/' + id)`，等待 `gate.started` 再 `gate.release()`。
