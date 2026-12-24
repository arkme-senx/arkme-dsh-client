# 桌面端视频通话 macOS 摄像头权限、签名门禁与原生权限 IPC 契约 v3

> 最新编辑时间：2026-12-24 22:53 (UTC+08:00)

## 1. 硬性红线（DO NOTs）

1. **macOS Hardened Runtime 与 MAS 沙箱必须正确配置摄像头与麦克风权限**：
   - Developer ID 发行版：`build/entitlements.mac.plist`（主进程）与 `build/entitlements.mac.inherit.plist`（Helpers）必须同时包含 `com.apple.security.device.camera` 与 `com.apple.security.device.audio-input`；
   - MAS 沙箱版：主进程 `build/mas/entitlements.dev.plist` 声明 `com.apple.security.device.camera` 与 `com.apple.security.device.audio-input`，Helpers 通过 `build/mas/entitlements.inherit.plist` 声明 `com.apple.security.app-sandbox` + `com.apple.security.inherit` 继承主进程权限。
2. **禁止弱化签名、Helper 与 Info.plist 校验门禁**：
   - Developer ID：`src/macos-signature.ts`、`scripts/verify-macos-signature.mjs` 与 `scripts/ci/verify-macos.cjs` 强制校验主 App 与至少 1 个 Helper（`helperCount > 0`）的 `device.camera` + `device.audio-input` 权限，以及主 App `Contents/Info.plist` 非空 `NSCameraUsageDescription` / `NSMicrophoneUsageDescription`；
   - MAS：`scripts/mas/verify-dev.mjs` 强制校验主 App 具备 `device.camera` + `device.audio-input`、非空 `NSCameraUsageDescription` / `NSMicrophoneUsageDescription`，以及 `Contents/Frameworks` 下至少存在 1 个 Helper 且每个 Helper 均具备 `com.apple.security.app-sandbox` + `com.apple.security.inherit`。
3. **Electron Session `media` 权限必须严格收敛到活跃 Harness 来源与可信 WebContents**：`src/harness-permission-policy.ts`（`shouldAllowHarnessMedia`）在 `check` 与 `request` 两阶段均统一校验 `requestingOrigin`、`securityOrigin`、`requestingUrl` 与 `embeddingOrigin`，仅放行当前 loopback `activeHarnessOrigin` 的主窗、主窗同源子帧以及已注册的通话/独立会话/快问顶层 `WebContents`，拒绝外部站点与跨源 iframe 访问摄像头/麦克风。
4. **原生媒体权限 IPC 必须严格校验可信来源、全局串行弹窗并在弹窗间复核生命周期**：`arkme-call:request-media-permissions` 仅接受当前活跃 Harness 主窗主帧调用（非可信来源 fail-closed 返回 `{ supported: false }`）；通过共享串行队列在 macOS 上逐个检查/申请 `microphone` → `camera`，并在每次实际触发 `askForMediaAccess` 前后复核初始 Harness origin 与主窗存活状态（来源变化或窗口销毁时立即中止，绝不为失效页面弹出第二个系统弹窗）；非 macOS 平台返回 `{ supported: false, platform }` 由插件回落标准 `getUserMedia`。
5. **MAS 打包必须解包 `dist/call-preload.cjs`**：`scripts/mas/pack-client.mjs`、`scripts/mas/build-dev.mjs` 与 `scripts/mas/verify-dev.mjs` 必须解包并校验 `app.asar.unpacked/dist/call-preload.cjs`，保证沙箱通话视图 preload 正常加载。
6. **通话窗口日志与预加载转发严禁泄露任意认证方案凭据或 Data URL**：`call-preload.cts` 与 `call-window.ts` 统一脱敏任意 `Authorization` 方案（`Bearer` / `Basic` / `Digest` 等）、URL 敏感查询参数、含参数/非 Base64 的 `data:image/...`；`call-window.ts` 使用 Electron 43 单参数 `console-message` 监听，并对 `sourceId` 仅保留 `http:`/`https:`/`file:` 的无查询路径，非预期协议（含 `data:`）一律脱敏为 `[redacted-source]`。

## 2. 本仓源码锚点

- 权限清单与 Info.plist：`build/entitlements.mac.plist`、`build/entitlements.mac.inherit.plist`、`build/mas/entitlements.dev.plist`、`package.json`、`electron-builder.test-config.cjs`、`scripts/mas/build-dev.mjs`、`scripts/mas/pack-client.mjs`、`scripts/mas/verify-dev.mjs`
- 签名、权限策略与 CI 门禁：`src/macos-signature.ts`、`src/harness-permission-policy.ts`、`scripts/verify-macos-signature.mjs`、`scripts/ci/verify-macos.cjs`
- 原生桥与诊断：`src/call-window.ts`、`src/call-preload.cts`、`src/preload.cts`、`src/main.ts`
