# 跨端功能契约与避坑索引 v15

> 最新编辑时间：2026-12-28 08:32 (UTC-08:00)

本目录沉淀桌面宿主仓（`arkme-dsh-client`）的关键架构红线与运行环境约定。

| 功能名称 | 状态 | 最新版本 | 契约文档 | 核心源码入口 | 最近更新 |
| --- | --- | --- | --- | --- | --- |
| 桌面端图片独立预览窗口自适应包裹尺寸（`320×260` 图片最小尺寸、按媒体分桶记忆与意图锁、受限 `fit`/`reveal-opener` IPC 与 `version:1` 四象限兼容） | 🧪 已过双仓单测 + `preload-smoke` + 真实 macOS Electron 43.2.0 实机 E2E 与 R1/R2 交叉评审（`feat/c20261228-image-preview-ux`） | v1 | [desktop-image-preview-window.md](./desktop-image-preview-window.md) | `src/attachment-preview-window.ts`, `src/attachment-preview-native.ts`, `src/preload.cts` | 2026-12-28 08:32 |
| 桌面端视频通话 macOS 摄像头 Entitlement、签名门禁、原生 TCC 权限 IPC 与通话窗口诊断日志 | 🔧 开发自测与正式发版推进中（`codex/c20261224-macos-camera-entitlement-ipc`） | v3 | [desktop-video-call-resilience.md](./desktop-video-call-resilience.md) | `build/entitlements.mac*.plist`, `src/macos-signature.ts`, `src/harness-permission-policy.ts`, `src/call-window.ts`, `src/call-preload.cts`, `src/preload.cts`, `scripts/ci/verify-macos.cjs`, `scripts/mas/verify-dev.mjs` | 2026-12-24 23:00 |
| 桌面端 Arko 随身快捷窗、系统托盘与零弹窗截屏桥（含跨帧/沙箱小程序长屏截图、纯无边框、主题底色与按屏位置记忆） | 🚀 4 轮跨模型评审收敛 + 真实 macOS Electron 43 实机验证 + 全量构建/单测门禁通过，合入 `dev` → `master` 发布（`codex/c20261223-arko-quick-window-drag`） | v3 | [arko-desktop-floating-companion.md](./arko-desktop-floating-companion.md) | `src/arko-quick-window.ts`, `src/arko-long-screenshot.ts`, `src/preload.cts`, `src/main.ts` | 2026-12-23 15:44 |
| 桌面端小程序独立新窗口（单层 36px 融合标题栏、单窗预热待命池、`get-bounds` 原生尺寸记忆、无损缩放与旧壳兼容） | 🧪 已过单测 + `preload-smoke` + 真实 Electron 43.2.0 E2E（`feat/c20261228-miniapp-launch-perf-bounds`） | v5 | [miniapp-desktop-window.md](./miniapp-desktop-window.md) | `src/miniapp-windows.ts`, `src/miniapp-window-ipc.ts`, `src/preload.cts`, `src/main.ts`, `src/runtime-inplace-refresh.ts` | 2026-12-28 00:28 |
| Arkme 运行环境客户端内热刷新（免重启激活、防死锁逃生阀、远端熔断策略与弱网下载韧性） | 🔧 已完成 v2 防死锁状态机、共享安全门禁、Manifest `refreshPolicy` 与高水位断点重试/短冷却 | v2 | [runtime-inplace-refresh.md](./runtime-inplace-refresh.md) | `src/main.ts`, `src/runtime-inplace-refresh.ts`, `src/runtime-update-notice.ts`, `src/preload.cts`, `src/runtime/manifest.ts`, `src/runtime/download.ts`, `src/runtime/manager.ts` | 2026-12-15 13:09 |
| 桌面语言、时区、外观与录音上传目录持久保存 | 🔧 新增外观（`dsh:theme`）跨端口持久化、`supportedKeys` 能力协商与 `nativeTheme.themeSource` 同步（`codex/c20261221-persist-desktop-theme`） | v2 | [desktop-preferences-and-upload-directory.md](./desktop-preferences-and-upload-directory.md) | `src/desktop-presentation-preferences.ts`, `src/preload.cts`, `src/main.ts`, 原生录音 picker | 2026-12-21 09:28 |
| DSH 按需 PATH 补齐与 Mac 318 独立发布验收 | 待 Mac 发布验收 | v2 | [desktop-dsh-login-path-and-miniapp-ux.md](./desktop-dsh-login-path-and-miniapp-ux.md) | `src/login-shell-path.ts`, `src/harness-supervisor.ts`, `scripts/ci/recover-macos-318.mjs`, `.github/workflows/recover-macos-318.yml` | 2026-11-28 01:01 |
| 首次安装跳过 DeepSeek Harness 与按需补装契约 | 待实机验收 | v1 | [on-demand-harness-install.md](./on-demand-harness-install.md) | `src/runtime/installer.ts`, `src/runtime/manager.ts`, `src/main.ts`, `src/standalone-core-supervisor.ts`, `src/desktop-capability-bridge.ts`, `src/desktop-image-processor.ts` | 2026-12-01 18:20 |
| 桌面端视频通话防息屏保活（主进程 `powerSaveBlocker` `prevent-display-sleep` 门控与窗口生命周期清理） | 🧪 单测通过，评审验证中（`fix/c20261228-call-screen-keep-awake`） | v1 | [call-screen-keep-awake.md](./call-screen-keep-awake.md) | `src/call-window.ts`, `tests/call-window.test.ts` | 2026-12-28 06:58 |
