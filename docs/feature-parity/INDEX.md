# 跨端功能契约与避坑索引 v1

> 最新编辑时间：2026-11-27 21:24 (UTC-08:00)

本目录沉淀桌面宿主仓（`arkme-dsh-client`）的关键架构红线与运行环境约定。

| 功能名称 | 状态 | 最新版本 | 契约文档 | 核心源码入口 | 最近更新 |
| --- | --- | --- | --- | --- | --- |
| DSH 子进程按需登录 Shell PATH 补齐（不触碰冷启动） | 🧪 验证中 | v1 | [desktop-dsh-login-path-and-miniapp-ux.md](./desktop-dsh-login-path-and-miniapp-ux.md) | `src/login-shell-path.ts`, `src/harness-supervisor.ts`, `src/main.ts` | 2026-11-27 21:24 |
