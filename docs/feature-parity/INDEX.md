# 跨端功能契约与避坑索引 v4

> 最新编辑时间：2026-12-10 03:22 (UTC-08:00)

本目录沉淀桌面宿主仓（`arkme-dsh-client`）的关键架构红线与运行环境约定。

| 功能名称 | 状态 | 最新版本 | 契约文档 | 核心源码入口 | 最近更新 |
| --- | --- | --- | --- | --- | --- |
| 桌面端 Arko 随身快捷窗、系统托盘与零弹窗截屏桥 | Phase 1 开发自测中 | v1 | [arko-desktop-floating-companion.md](./arko-desktop-floating-companion.md) | `src/arko-quick-window.ts`, `src/preload.cts`, `src/main.ts` | 2026-12-10 03:22 |
| 桌面语言、时区与录音上传目录持久保存 | 本地设置实测通过，原生目录定位待实测 | v1 | [desktop-preferences-and-upload-directory.md](./desktop-preferences-and-upload-directory.md) | 通用设置 owner、preload、原生录音 picker | 2026-12-03 10:26 |
| DSH 按需 PATH 补齐与 Mac 318 独立发布验收 | 待 Mac 发布验收 | v2 | [desktop-dsh-login-path-and-miniapp-ux.md](./desktop-dsh-login-path-and-miniapp-ux.md) | `src/login-shell-path.ts`, `src/harness-supervisor.ts`, `scripts/ci/recover-macos-318.mjs`, `.github/workflows/recover-macos-318.yml` | 2026-11-28 01:01 |
| 首次安装跳过 DeepSeek Harness 与按需补装契约 | 待实机验收 | v1 | [on-demand-harness-install.md](./on-demand-harness-install.md) | `src/runtime/installer.ts`, `src/runtime/manager.ts`, `src/main.ts`, `src/standalone-core-supervisor.ts`, `src/desktop-capability-bridge.ts`, `src/desktop-image-processor.ts` | 2026-12-01 18:20 |
