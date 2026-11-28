# 跨端功能契约与避坑索引 v2

> 最新编辑时间：2026-11-28 00:57 (UTC-08:00)

本目录沉淀桌面宿主仓（`arkme-dsh-client`）的关键架构红线与运行环境约定。

| 功能名称 | 状态 | 最新版本 | 契约文档 | 核心源码入口 | 最近更新 |
| --- | --- | --- | --- | --- | --- |
| DSH 按需 PATH 补齐与 Mac 318 独立发布验收 | 待 Mac 发布验收 | v2 | [desktop-dsh-login-path-and-miniapp-ux.md](./desktop-dsh-login-path-and-miniapp-ux.md) | `src/login-shell-path.ts`, `src/harness-supervisor.ts`, `scripts/ci/recover-macos-318.mjs`, `.github/workflows/recover-macos-318.yml` | 2026-11-28 00:57 |
