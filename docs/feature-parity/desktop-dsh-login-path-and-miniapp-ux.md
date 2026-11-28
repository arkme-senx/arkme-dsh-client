# DSH 子进程按需登录 Shell PATH 补齐契约 v1

> 最新编辑时间：2026-11-27 21:24 (UTC-08:00)

## 1. 产品拍板与禁止项（DO NOTs）

- **严禁在 Electron 主进程冷启动或 `StandaloneCoreSupervisor` 阶段执行 Shell 探测**：桌面启动已与 DeepSeek Harness 解耦，`login-shell-path.ts` 仅允许由 `HarnessProcessSupervisor.launch()` 在真正拉起 DSH 子进程时调用（进程级缓存，超时 1.5s）。
- **POSIX 严禁把内置 `harness/node_modules/.bin` 排在用户工具链前**：`withBundledPackageManagerEnvironment` 在非 Windows 下传 `{ appendBundledBin: true }`，确保用户真实 `node`/`npm`/`pnpm`/`brew` 优先，内置 Electron-as-Node shim 仅作兜底。

## 2. 核心源码锚点

- `src/login-shell-path.ts`、`src/harness-supervisor.ts`、`src/main.ts`
- 单测：`tests/login-shell-path.test.ts`、`tests/harness-supervisor.test.ts`
