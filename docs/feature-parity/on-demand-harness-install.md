# 首次安装跳过 DeepSeek Harness 与按需补装契约 v1

> 最后更新：2026-12-01  
> 关联代码：`src/runtime/installer.ts`、`src/runtime/manager.ts`、`src/main.ts`、`src/standalone-core-supervisor.ts`、`src/desktop-capability-bridge.ts`、`src/desktop-image-processor.ts`

## 1. 两阶段安装与双 Receipt 契约

- **Stage A（首次安装，`plugin-only`）**：
  - 官网正式版在 `ARKME_UPRIGHT_SHELL !== "0"` 且本地尚未具备 `harnessProvisioned === true` 时，仅下载并解压 `requiredPlugin.tar.zst` 至 `releases/<releaseId>/plugin/`，写入 `plugin-install-receipt.json`。
  - 强校验必需入口：`package.json`、`cordis.patch.yml`、`lib/index.js`、`lib/client.js`、`lib/standalone-core.js`、`lib/standalone-shell.js`，以及全部存在的 `lib/standalone-shell.css` 与 `lib/standalone-chunks/**`。
  - 缺失 Standalone 必需入口时必须阻断为 `STANDALONE_BUNDLE_MISSING` / `BadRuntimeReleaseBlockedError` 提示修复核心组件，**禁止静默升级为下载 Harness**（仅显式设置 `ARKME_UPRIGHT_SHELL=0` 时允许回退传统全量模式）。
- **Stage B（按需补装，`harness-only`）**：
  - 仅允许由用户显式点击「下载并启动」触发（IPC `arkme-desktop-engine:install-and-start`）。菜单项「选择项目…」「重新启动 Harness」及所有非确认入口在未安装时必须先导向统一介绍卡片，禁止绕过确认静默下载。
  - 在独立 `staging/<releaseId>-harness-<uuid>` 中解包 `harness.tar.zst`，先校验只读 `releases/<releaseId>/plugin/` 的 `plugin-install-receipt.json` 后复制到 `staging/harness/node_modules/@senguoyun/dsh-arkme`，校验完整布局并生成 `install-receipt.json`。
  - **提交点（Commit Point）**：通过最后一次 `signal.throwIfAborted()` 后，顺序原子移动 `harness/` 与 `install-receipt.json` 到 `releases/<releaseId>/`。提交点完成后若并发收到取消，仅取消后续启动，保留已落盘的 `harnessInstalled: true` 与 `status: "idle"`，绝不可卡在 `installing / 100%`。
  - **运行中无锁安全**：绝不覆写或删除正在执行 `standalone-core.js` 的 `releases/<releaseId>/plugin/` 目录（保障 Windows NTFS 零文件锁冲突）。
- **双 Receipt 完整性校验**：
  - 当 `releases/<releaseId>/` 同时存在 `install-receipt.json` 与 `plugin-install-receipt.json` 时，`resolveRelease()` **必须同时校验两份 receipt**，严禁仅校验 `harness/` 而跳过实际执行的 `plugin/` 目录。

## 2. 并发互斥、持久化与重置语义

- `ElectronRuntimeManager` 所有 `state.json` 提交通过 `runStateCommit` 串行化；`ensureDirectories()` 默认只创建目录，**禁止在并发阶段递归清空公共 `staging/`**。
- `installHarnessInFlight` 期间后台 `stageLatest` / `stageLatestIfStale` 直接返回 `"deferred"`；若并发 `stageLatest` 在 `harnessProvisioned` 变为 `true` 后才结束 `plugin-only` 下载，丢弃该 `plugin-only` 候选并返回 `"deferred"`，严禁覆盖单调的 `harnessProvisioned: true`。
- **重置语义（修复运行环境 vs 卸载）**：`resetCurrentEnvironment()` 默认保留 `harnessProvisioned`（并从已验证/历史 `install-receipt.json` 回填老用户），避免修复运行环境后丢失预热与后续全量更新资格；仅显式传入 `clearHarnessProvisioned: true` 才清除。

## 3. 生命周期解耦与严格懒启动

- `dshHarnessInstallPromise` 仅覆盖 Harness 下载/落盘提交，不嵌套等待 `ensureBackgroundDshEngineStarted()`。
- 退出 / 切账号 / 重置 / 重启停止顺序：先递增 `dshEngineGeneration` + 取消 warmup + 中止下载 + **立即 `controller.stop()`**，再 `Promise.allSettled([pendingInstall, pendingStart])`，避免阻塞至 90s readiness 超时。
- **装好 Harness 后恢复默认行为**：下次冷启动在 `dshLazyMode === false` 时恢复 2.2s 后台预热；若用户手动开启 `dshLazyMode === true`，**包含 candidate probation 在内均严格不自动预热**——Standalone Core 通过健康校验后调用 `deferCandidateTrialUntilHarnessStart` 清除 `candidateAttemptedAt`，待用户真正启动 Harness 前由 `beginCandidateHarnessTrial` 写入试用标记，既尊重懒启动又保持崩溃自动回滚语义。

## 4. 独立核心动态依赖桥接

- Electron 主进程通过 `desktopCapabilityBridge` 的独立受限路径 `/v1/image`（仅 loopback + Bearer + sessionId，保留 `/v1/actions` 的 16KB 严格上限）提供插件无 `sharp` 时的图像裁剪/校验/缩略图能力。
- Harness 就绪后通过 `ARKME_HARNESS_NODE_MODULES` 环境变量及 `/_arkme-core/engine-target` 热注入 `harness/node_modules`，让运行中的 `standalone-core.js` 免重启升级到原生 `sharp`。
