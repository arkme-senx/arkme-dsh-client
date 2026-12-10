# 跨端功能契约：桌面端 Arko 随身快捷窗、系统托盘与零弹窗截屏桥 v1

> 最新编辑时间：2026-12-10 03:22 (UTC-08:00)  
> 状态：`🔵 Phase 1 开发自测中` ｜ 分支：`feat/c20261210-arko-ubiquitous-float-p1`

## 1. 产品拍板与明确禁止项（DO NOTs）

1. **OS 级全局快捷窗 + Tray**：默认注册全局热键（macOS `Option+Space`、Windows/Linux `Alt+Space`，冲突自动回退 `Cmd/Ctrl+Shift+A` 并支持用户改键持久化），按需唤起无边框轻量 Arko 快捷窗（`?arkmeQuickArko=1`，共享 `mainWindow.webContents.session`，零 Token 复制），同时提供系统托盘入口。
2. **零权限像素级窗口截屏桥（`arkme-arko-float:capture-page`）**：在主窗、小程序窗（含独立 `BrowserWindow`）或全局快捷窗收到 `client.screen.screenshot_share.v1` 时，由主进程调用 `targetWindow.webContents.capturePage()` 像素级截取底层窗口（原生支持沙箱小程序 iframe / Canvas / WebGL 不白屏），严禁静默截屏，设备隐私锁（`desktopDeviceLock.protected`）开启时强制返回 `privacy_locked`。
3. **严格主帧来源校验**：所有 `arkme-arko-float:*` IPC 必须校验 `event.senderFrame === event.sender.mainFrame` 且同源且属于已授权窗口，**严禁沙箱小程序 `<iframe>` 直接调用截屏或剪贴板 IPC**。
4. **切号/退出即时失效**：主窗口关闭、顶层导航或切账号时立即销毁快捷窗（`arkoQuickWindow.invalidate()`）防串号泄漏。

## 2. 核心源码锚点

- `src/arko-quick-window.ts`、`src/preload.cts`（`window.arkmeArkoFloat`）、`src/main.ts`、`tests/arko-quick-window.test.ts`
