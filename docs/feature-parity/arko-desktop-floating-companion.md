# 跨端功能契约：桌面端 Arko 随身快捷窗、系统托盘与零弹窗截屏桥（含跨帧长屏截图） v3

> 最新编辑时间：2026-12-23 13:28 (UTC+08:00)
> 状态：`🔵 快捷窗纯无边框、深浅主题底色联动与按屏位置记忆已实现并验证` ｜ 分支：`codex/c20261223-arko-quick-window-drag`

## 1. 产品拍板与明确禁止项（DO NOTs）

1. **OS 级全局快捷窗 + Tray**：默认注册全局热键（macOS `Option+Space`、Windows/Linux `Alt+Space`，冲突自动回退 `Cmd/Ctrl+Shift+A` 并支持用户改键持久化），按需唤起纯无边框轻量 Arko 快捷窗（`frame: false`，**严禁**与 `titleBarStyle: "hiddenInset"` 混用导致 macOS 交通灯冲突；`?arkmeQuickArko=1`，共享 `mainWindow.webContents.session`，零 Token 复制），同时提供系统托盘入口。快捷窗背景色跟随 `nativeTheme.shouldUseDarkColors` 并动态响应主题变更；唤起时跟随鼠标所在显示器并恢复该屏上次用户拖拽位置（程序定位期间抑制写回，最多保留 16 屏 DIP 坐标并在屏幕变更/拔插时自动夹紧至 `workArea`）。
2. **零权限像素级窗口截屏桥（`arkme-arko-float:capture-page`）**：在主窗、小程序窗（含独立 `BrowserWindow`）或全局快捷窗收到 `client.screen.screenshot_share.v1` 时，由主进程调用 `targetWindow.webContents.capturePage()` 像素级截取底层窗口（原生支持沙箱小程序 iframe / Canvas / WebGL 不白屏），严禁静默截屏，设备隐私锁（`desktopDeviceLock.protected`）开启时强制返回 `privacy_locked`。
3. **跨帧长屏/整页截图桥（`probe-long-page` / `capture-long-page` / `abort-long-page`）**：
   - 主进程经 `WebFrameMain.framesInSubtree` 仅探测/滚动受信任的同源帧与回环沙箱小程序帧（`http://127.0.0.1|localhost|[::1]/miniapp-preview/...`），**严禁**放宽 `sandbox: true`/`webSecurity: true` 或将外部来源纳入探测；
   - 通过 `document.elementsFromPoint`（忽略 `[data-arko-companion="true"]`）自动锁定最前端可见滚动面板或沙箱小程序 `<iframe>`，精确剔除宿主 `<iframe>` 边框（`clientLeft/clientTop`）与圆角并临时隐藏 `scrollbar-width` 及非首屏 `sticky` 吸顶条；
   - 按 `8 屏 / 12000px` 高度与 `36M px` 面积预算分片 `capturePage(rect)` 并用 `Buffer.copy` 无损拼接 Retina BGRA 位图（PNG > `17 MiB` 自动等比降采样保持全通路 PNG 兼容）；
   - 开始、每分片前后、写入前校验隐私锁、`generation`、窗口允许表与 `mainFrame/targetFrame` URL 漂移，任一变化立即终止并恢复原滚动位与样式。
4. **严格主帧来源校验**：所有 `arkme-arko-float:*` IPC 必须校验 `event.senderFrame === event.sender.mainFrame` 且同源且属于已授权窗口，**严禁沙箱小程序 `<iframe>` 直接调用截屏或剪贴板 IPC**。
5. **切号/退出即时失效**：主窗口关闭、顶层导航或切账号时立即销毁快捷窗（`arkoQuickWindow.invalidate()`）并中止全部进行中的长图任务，防串号泄漏。

## 2. 核心源码锚点

- `src/arko-quick-window.ts`、`src/arko-long-screenshot.ts`、`src/preload.cts`（`window.arkmeArkoFloat`）、`src/main.ts`、`tests/arko-quick-window.test.ts`、`tests/arko-long-screenshot.test.ts`
