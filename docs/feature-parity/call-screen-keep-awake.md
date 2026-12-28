# 视频通话防息屏保活与纯语音听筒贴耳熄屏跨端契约 v1

> 最新编辑时间：2026-12-28 06:58 (UTC-08:00)

## 1. 背景与核心目标
- **线上痛点**：原 iOS / Android 视频通话（含底层的腾讯 `TUICallKit_Swift` / `AtomicXCore` / `rtc_room_engine` / `LiteAVSDK`）均未申请屏幕常亮，对方长时间不触屏触发系统自动锁屏后摄像头采集即中断，导致另一端画面黑屏/冻结。
- **产品红线（对齐微信）**：
  1. **真人视频通话**：拨号/振铃/连接中/通话中（含 App 内悬浮小窗，即使关闭己方本地摄像头）全程禁用自动息屏，**严禁**开启贴耳熄屏。
  2. **Arko AI 实时通话**：有效通话且摄像头开启期间保持屏幕常亮；摄像头关闭/退后台即释放常亮。
  3. **纯语音通话**：不因通话本身强制常亮（避免放桌耗电/烧屏）；仅**已接通**且**系统实际输出严格为内置听筒**（非扬声器、非蓝牙/有线耳机/USB/AirPlay/CarAudio）时启用贴耳熄屏防误触，移开后恢复亮屏。
  4. **单写入者 + 身份租约**：所有涉及屏幕常亮的模块（通话、BLE 固件/录音传输、小程序 `setKeepScreenOn`、压测工具）统一通过身份 Lease 仲裁器提交需求，彻底淘汰 `priorIdleTimerState` 快照恢复与裸 `clearFlags(FLAG_KEEP_SCREEN_ON)`。
  5. **常亮 vs 贴耳优先级**：视频通话常亮永远屏蔽贴耳熄屏；纯语音听筒贴耳期间，贴耳防误触优先于后台 BLE/小程序的视觉常亮效果，但保留其租约，挂断或切外放后自动恢复。

## 2. 严禁事项（DO NOTs）
- **DO NOT** 在非统一协调器中直接写 `UIApplication.shared.isIdleTimerDisabled`、`Window.addFlags/clearFlags(FLAG_KEEP_SCREEN_ON)` 或 `win.setWindowKeepScreenOn(...)`。
- **DO NOT** 仅凭 `speakerOn == false` 或 SDK 的 `AudioRoute.earpiece` 开启贴耳熄屏，必须校验系统真实音频输出路由（iOS `AVAudioSession.currentRoute.outputs`，Android `AudioManager.communicationDevice` / `GET_DEVICES_OUTPUTS`）。
- **DO NOT** 在贴耳熄屏触发 `willResignActive` / `onPause` / 失焦时释放通话贴耳状态（否则会形成「贴耳熄屏→释放→亮屏→再获取」闪屏死循环）；贴耳控制权必须绑定**通话会话生命周期**而非视图可见性。
- **DO NOT** 在 Android 挂断或切外放时传 `PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY`（会导致贴耳挂断后黑屏卡滞）；统一使用非引用计数锁（`setReferenceCounted(false)`）并直接 `if (isHeld) release()`。
- **DO NOT** 在 HarmonyOS 上用 `window.getLastWindow(context)` 猜测主窗/通话子窗；必须对 `mainWindow` 与 `TUICallKitSubWindow` 分别持有真实窗口引用并串行提交异步写入。
- **DO NOT** 在 iOS 引入 Apple CallKit 或破坏 `Pods/TUICallKit_Swift` 补丁校验；不得在诊断日志输出用户/房间 PII。

## 3. 各端架构锚点与平台边界

| 端 | 统一协调器 / 策略核 | 接入方 | 平台边界与说明 |
| --- | --- | --- | --- |
| **iOS** (`jotmo-frontend-ios`) | `Sources/JotmoCore/ScreenAwakePolicy.swift`、`App/NativeScreenAwakeCoordinator.swift` | `App/NativeTencentCallSDK.swift`、`App/NativeAICallOwner.swift`、`App/RecorderDevices/BLEManager.swift`、`App/NativeMiniAppShellView.swift`、`App/NativePerfAuditFixture.swift` | `@MainActor` 去重写入 `isIdleTimerDisabled` 与 `isProximityMonitoringEnabled`；监听 `CallStore`、`DeviceStore`、`AVAudioSession.routeChangeNotification`、`didBecomeActiveNotification`。 |
| **Android** (`jotmo-frontend-android`) | `core/src/main/kotlin/com/jotmo/runtime/calls/CallScreenAwakePolicy.kt`、`app/.../ui/window/WindowKeepScreenOnCoordinator.kt`、`app/.../calls/runtime/AndroidCallProximityController.kt` | `HumanCallPage.kt`、`HumanCallFloatingOverlay.kt`、`AiCallPage.kt`、`AndroidHumanCallDriver.kt`、`DeviceFirmwareUpdateSheet.kt`、`MiniAppWaveAControllers.kt`、`AndroidManifest.xml` (`WAKE_LOCK`) | 按实际 `Window` 仲裁 `FLAG_KEEP_SCREEN_ON`；小窗同步设置 `content.keepScreenOn`；会话级持有 `PROXIMITY_SCREEN_OFF_WAKE_LOCK` 并监听 `AudioDeviceCallback` + `OnCommunicationDeviceChangedListener`（API 31+）。 |
| **HarmonyOS** (`jotmo-frontend-harmony-v2`) | `third_party/TUIKit_Harmony/call/src/main/ets/manager/ScreenStateManager.ets`（经 `Index.ets` 导出） | `TUICallKit.ets`、`SubWindowManager.ets`、`AccountWorkspacePage.ets`（BLE）、`HomeAICallPage.ets`（AI 视频）、`MiniAppRuntimeAssembly.ets`（小程序） | 绑定真实 `mainWindow` + `TUICallKitSubWindow` 并按窗串行刷写；仅视频通话申请常亮。**平台边界**：HarmonyOS NEXT 公开 SDK 无三方可用贴耳熄屏锁（`PROXIMITY_SCREEN_CONTROL` 非三方公开能力），纯语音贴耳熄屏在鸿蒙端暂不支持，不伪造黑屏遮罩。 |
| **桌面端** (`arkme-dsh-client`) | `src/call-window.ts`（主进程 `powerSaveBlocker`） | `installCallWindow` | 仅可见且未最小化的活跃视频通话窗口持有 `prevent-display-sleep`；最小化/隐藏/挂断/崩溃/`dispose()` 立即释放；音频通话不阻止息屏。 |

## 4. 踩坑与回归清单（Gotchas）
1. **旧快照恢复互相覆盖**：BLE 传录音先开常亮，视频通话随后加入，BLE 结束时按旧 `priorIdleTimerState = false` 写回会直接干掉视频常亮 → 必须全量迁移到单写入者 Lease 集合。
2. **鸿蒙 `beginCall`/`endCall` 与子窗时序错位**：旧代码 `beginCall()` 在建子窗前取主窗、`endCall()` 在销子窗前再调 `getLastWindow()` 命中子窗，导致子窗没常亮且主窗泄漏常亮 → 必须显式 `attachWindowStage` + `bindSubWindow`/`unbindSubWindow`。
3. **iOS 独立 Python BLE 测试桩**：`tools/test_case_background_recovery.py` 抽取 `BLEManager.swift` 方法独立编译，迁移 `BLEManager` 后需同步更新该脚本中的 `NativeScreenAwakeCoordinator` 测试桩。

## 5. 跨端最小验收清单
- [ ] 视频通话（含接通后不触屏超过系统自动锁屏时间、关闭本地摄像头仅看对方画面、切到 App 内小窗）不自动熄屏锁屏。
- [ ] 视频通话挂断/异常结束/登出后，屏幕常亮立即释放，恢复系统正常自动息屏。
- [ ] 纯语音通话已接通且为内置听筒输出时（iOS/Android），贴近耳朵息屏、移开恢复；切扬声器或连蓝牙/有线耳机后贴耳不再黑屏，且不强制常亮。
- [ ] BLE 传输 / 小程序常亮与视频/语音通话交错启停，不互冲、不泄漏。
- [ ] Arko AI 通话开启摄像头期间不自动息屏，关闭摄像头或退后台立即释放。
- [ ] 桌面端可见视频通话窗口持有 `prevent-display-sleep`，最小化/隐藏/挂断/崩溃/退出立即释放。
