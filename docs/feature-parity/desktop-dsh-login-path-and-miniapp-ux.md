# DSH 子进程按需 PATH 补齐与 Mac 发布契约 v2

> 最新编辑时间：2026-11-28 01:01 (UTC-08:00)

## 1. 产品拍板与禁止项（DO NOTs）

- **严禁在 Electron 主进程冷启动或 `StandaloneCoreSupervisor` 阶段执行 Shell 探测**：桌面启动已与 DeepSeek Harness 解耦，`login-shell-path.ts` 仅允许由 `HarnessProcessSupervisor.launch()` 在真正拉起 DSH 子进程时调用（进程级缓存，超时 1.5s）。
- **POSIX 严禁把内置 `harness/node_modules/.bin` 排在用户工具链前**：`withBundledPackageManagerEnvironment` 在非 Windows 下传 `{ appendBundledBin: true }`，确保用户真实 `node`/`npm`/`pnpm`/`brew` 优先，内置 Electron-as-Node shim 仅作兜底。

## 2. 核心源码锚点

- `src/login-shell-path.ts`、`src/harness-supervisor.ts`、`src/main.ts`
- 单测：`tests/login-shell-path.test.ts`、`tests/harness-supervisor.test.ts`

## 3. Mac 318 独立发布边界

- 用户已明确要求 Mac 优先并在 Mac 实测后收尾；Windows 由周鹏后续验证，本次不等待或激活 Windows。
- PR #129 / `736e176` 的 Mac 构建成功，但 Run #43 因 Windows SimplySign 取码超时而跳过最终发布。`3.0.39 (317)` 仍是旧外壳，插件版本不能证明外壳 PATH 修复已安装。
- `recover-macos-318.mjs` 沿用 313 的一次性上传补救，固定原 run/job/artifact、归档和 platform.json 摘要，逐文件验证 PKG/ZIP/YAML/blockmap 后使用既有 scoped grants 上传并读回 CDN 摘要；仅允许 master 上手动运行，或修改该 workflow 且提交含 `Run-Mac318-Recovery: true` 的明确触发，均沿用 prod 环境权限。
- 目标为 `3.0.40 (318)`，不申请新批次、不重建、不覆盖异字节对象、不伪造签名证据、不自动切换发布指针。随后经现有管理 API 校验兼容范围并激活 Mac，记录此前版本作为回滚依据。
- 本维护提交使用既有 `Arkme-CI-Batch:` 跳过标记，避免再次启动包含 Windows 的默认构建；源码版本回写至 3.0.40 / 318，防止后续批次复用已发布版本。
- Mac 独立激活后，原跨平台批次不能假定可直接统一发布。Windows 后续必须核对线上版本与批次，保留旧 Windows stable。

## 4. 验收清单

- [ ] 原始成功 Mac job、归档及四个文件摘要、签名与公证全部核对。
- [ ] Mac arm64/x64 的 Runtime 兼容范围与公共更新 feed 正确，Windows stable 未改变。
- [ ] 安装后 GUI 启动的 DSH 可找到真实 node/npm/npx，冷启动仍不执行 shell 探测。
- [ ] 配合新插件真实点击市集时间、审核状态、小程序体验与只读桥接。
