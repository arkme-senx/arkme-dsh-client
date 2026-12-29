import {
  applyNativeThemeSource,
  DesktopPreferenceStore,
  pluginSupportsDesktopThemePreference,
  PRESENTATION_PREFERENCES_CHANGED_CHANNEL,
  registerPresentationPreferencesIpc,
  type DesktopThemePreference,
  type PresentationPreferences,
} from './desktop-presentation-preferences.js';
// PARITY_SPEC: docs/feature-parity/on-demand-harness-install.md
import { installGameWindowNative } from './game-window-native.js';
import { createElectronDesktopImageProcessor } from './desktop-image-processor.js';
import {harnessFailureDiagnostic} from './harness-process-lifetime.js';

function isBrokenStdioStreamError(error: unknown): boolean {
  const code = error !== null && typeof error === "object" && "code" in error
    ? (error as NodeJS.ErrnoException).code
    : undefined;
  return code === "EIO"
    || code === "EPIPE"
    || code === "EBADF"
    || code === "ERR_STREAM_DESTROYED"
    || code === "ERR_STREAM_WRITE_AFTER_END";
}

function installBrokenStdioErrorGuard(): void {
  const handleStreamError = (error: NodeJS.ErrnoException): void => {
    if (isBrokenStdioStreamError(error)) return;
    throw error;
  };
  process.stdout?.on("error", handleStreamError);
  process.stderr?.on("error", handleStreamError);
}

installBrokenStdioErrorGuard();
import { readLocalChat } from './local-chat-read.js';
import { focusWindowsUpdateWindow } from "./windows-update-window.js";
import { installCallWindow } from './call-window.js';
import { activationFailurePackages, observeWebBootFailure } from "./web-boot-failure.js";
import {
  activateOptionalExtensionRecovery,
  isOptionalExtensionProfileFailure,
  prepareOptionalExtensionRecovery
} from "./optional-extension-recovery.js";
import {
  DeferredDshWarmupScheduler,
  DshEngineLaunchCancelledError,
  hasStandaloneCoreBundle,
  resolveEffectiveDshLazyMode,
  resolveInPlaceRefreshUrl,
  resolveNativeWindowBackgroundColor,
  resolveStandaloneLaunchNavigationMode,
  standaloneCoreAssetPaths,
  StandaloneCoreCrashRecoveryPolicy,
  StandaloneCoreSupervisor,
  UPRIGHT_DSH_WARMUP_DELAY_MS,
  type DesktopDshEngineState
} from "./standalone-core-supervisor.js";
import { profileCoreRecoveryKey } from "./profile-core-compatibility.js";
import { DesktopDeviceLockOwner } from "./device-lock-owner.js";
import { FileDeviceLockStore } from "./device-lock-store.js";
import { DeviceLockSurfaces } from "./device-lock-surfaces.js";
import { deviceAuthExecutable, runDeviceAuthentication } from "./device-lock-native-auth.js";
import { StartupDiagnostics } from "./startup-diagnostics.js";
import { release as osRelease } from "node:os";
import { pluginHostEnvironment } from "./plugin-host-policy.js";
import { revealAfterAccountAcknowledgement } from "./account-scope-navigation.js";
import { isMasChannel, resolveMasRuntime, MasBookmarks } from "./mas/runtime.js";
import {installScreenshotShortcut} from './screenshot-shortcut-ipc.js';
import { installScreenshotIpc } from './desktop-screenshot-ipc.js';
import { ConversationDraftSaveError, installConversationWindowIpc } from './conversation-window-ipc.js';
import { installAttachmentPreviewNative } from "./attachment-preview-native.js";
import { installDayReviewConfirmationWindow } from "./day-review-confirmation-window.js";
import { installLongArticleWindowIpc } from "./long-article-window-ipc.js";
import { installMiniAppWindowIpc } from "./miniapp-window-ipc.js";
import { installDocsMiniAppWindowIpc, resolveDocsMiniAppAssetPaths } from "./docs-miniapp-window.js";
import { installArkoQuickWindow } from "./arko-quick-window.js";
import { DesktopSessionSelection } from "./session-selection.js";
import { DesktopRecordingFiles, type RecordingFilesContext } from './recording-import-files.js';
import { NativeRecordingPicker } from './recording-file-picker.js';
import { DesktopVideoClipboard, videoClipboardIdentityAllowed, type VideoClipboardContext } from './video-clipboard.js';
import { createNativeVideoClipboard } from './video-clipboard-native.js';
import { harnessCookieHeader, type HarnessAuthSession } from "./harness-auth-session.js";
import { HarnessCookieInstaller } from "./harness-cookie-install.js";
import { HarnessPageReadiness, localHarnessMountFailure, settleHarnessPageRendering } from "./harness-page-ready.js";
import { assertPreviousHarnessExited } from "./harness-process-lifetime.js";
import { RuntimeDataTransactionStore, type RuntimeDataTransaction } from "./runtime-data-transaction.js";
import { beginRuntimeUpgrade, commitRuntimeUpgrade, recoverRuntimeUpgrade, restoreFailedRuntimeTrial, resetRuntimeAfterFailure } from "./runtime-upgrade.js";
import { RUNTIME_CACHE_EPOCH, readPreviousRuntimeBaseline, resolveRuntimeCacheRoot } from "./runtime/cache-epoch.js";
import { createDesktopDeviceReader, readDesktopComputerName } from "./desktop-device.js";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { access, mkdir, readFile } from "node:fs/promises";
import { RotatingLog } from "./rotating-log.js";
import path from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  powerMonitor,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  net,
  shell,
  type MenuItemConstructorOptions,
  type NativeImage
} from "electron";
import {
  ArkmeAppUpdateController,
  resolveSupportedAppUpdateTarget
} from "./app-update.js";
import {
  clearPendingAppUpdateInstall,
  reconcilePendingAppUpdateInstall,
  writePendingAppUpdateInstall
} from "./app-update-install-receipt.js";
import { readAppVersionCode } from "./app-version-code.js";
import { resolveArkmeAppIdentity } from "./app-identity.js";
import { AppQuitCancelledError, createAppQuitGuard, type AppQuitGuard } from "./app-quit-guard.js";
import { installApplicationMenuForPlatform } from "./application-menu.js";
import {
  type ArkmeDeepLinkIntent,
  ArkmeDeepLinkQueue,
  createDeepLinkHarnessUrl,
  createProtocolClientRegistration,
  findArkmeDeepLink,
  parseArkmeDeepLink
} from "./deep-link.js";
import { DesktopController } from "./desktop-controller.js";
import { openExternalBrowser, showRecordingLinkError } from "./external-browser.js";
import { DesktopExternalAiBridge } from "./external-ai-connect.js";
import { openWorkBuddyConnector } from "./workbuddy-launch.js";
import { resolveArkmePreloadPath } from "./desktop-capabilities.js";
import { AppUpdateNoticeCoordinator, registerAppUpdateNoticeIpc, installAppUpdateNoticeStyles } from "./app-update-notice.js";
import { createElectronAppUpdater } from "./electron-app-updater.js";
import { inspectWindowsUpdateEligibility } from "./windows-update-admission.js";
import {
  startDesktopCapabilityBridge,
  type DesktopAccountScopeIdentity,
  type DesktopAccountScopePort,
  type DesktopCapabilityBridge
} from "./desktop-capability-bridge.js";
import {
  arkmePluginSupportsDesktopAccountScope,
  DshAccountScopeStore,
  type DshAccountScopeChoice,
  type DshAccountScopeLaunch
} from "./dsh-account-scope.js";
import {
  DesktopLocationPermissionService,
  registerDesktopLocationIpc
} from "./desktop-location.js";
import {
  desktopNativeNotificationAvailable,
  desktopNotificationSettingsUrl,
  DESKTOP_NOTIFICATION_PERMISSION_CHANGED_CHANNEL,
  DESKTOP_NOTIFICATION_OPEN_SETTINGS_CHANNEL,
  DESKTOP_NOTIFICATION_PERMISSION_STATE_CHANNEL,
  DESKTOP_NOTIFICATION_REFRESH_PERMISSION_CHANNEL,
  DESKTOP_NOTIFICATION_READY_CHANNEL,
  DESKTOP_NOTIFICATION_READY_V2_CHANNEL,
  DESKTOP_NOTIFICATION_RESULT_V2_CHANNEL,
  DESKTOP_NOTIFICATION_SHOW_CHANNEL,
  DESKTOP_NOTIFICATION_UNREADY_V2_CHANNEL,
  desktopNotificationDocumentNavigationInvalidatesConsumer,
  DesktopNotificationCoordinator,
  isMacNotificationsNotAllowedError,
  parseDesktopNotificationPermissionState,
  rendererReportedDesktopNotificationPermission,
  type DesktopNotificationPermissionState,
  type HarnessNotificationWindow,
  type NativeNotification
} from "./desktop-notification.js";
import { startDirectoryPickerBridge, type DirectoryPickerBridge } from "./directory-picker-bridge.js";
import {
  HarnessProcessSupervisor,
  withBundledPackageManagerEnvironment,
  type HarnessState
} from "./harness-supervisor.js";
import { installHarnessPermissionPolicy } from "./harness-permission-policy.js";
import { registerMacWindowDragRegionReinstall } from "./mac-window-drag.js";
import { MacPointerWindowDrag } from "./mac-pointer-window-drag.js";
import { MacNotificationPermissionReader } from "./macos-notification-permission.js";
import { createMacCoreLocationDriver } from "./macos-core-location.js";
import { createDesktopNativeBadgeAdapter } from "./native-badge-adapter.js";
import { NativeBadgeCoordinator } from "./native-badge.js";
import {
  RUNTIME_UPDATE_NOTICE_PAGE_STATE_CHANNEL,
  RUNTIME_UPDATE_NOTICE_REFRESH_GUARD_CHANNEL,
  RUNTIME_UPDATE_NOTICE_REFRESH_GUARD_REPLY_CHANNEL,
  RUNTIME_UPDATE_NOTICE_RESTART_APP_CHANNEL,
  RUNTIME_UPDATE_NOTICE_RESTART_CHANNEL,
  RUNTIME_UPDATE_NOTICE_RETRY_CHANNEL,
  RuntimeUpdateNoticeCoordinator,
  installRuntimeUpdateNoticeStyles,
  registerRuntimeUpdateNoticeIpc,
  stageRuntimeUpdateInBackground,
  type RuntimeUpdateInPlaceRefreshResult,
  type RuntimeUpdateNoticeWindow
} from "./runtime-update-notice.js";
import {
  executeInPlaceRuntimeRefresh,
  executeSafeDesktopRestartGate,
  InPlaceRefreshCancelledError,
  type RendererRefreshGuardResult,
  type RuntimeRefreshPageState,
  type SharedDesktopRestartGateResult
} from "./runtime-inplace-refresh.js";
import {
  decideNavigation,
  type AppAction
} from "./navigation-policy.js";
import {
  commitRuntimeManagedProfileTransaction,
  provisionArkmeWebProfile,
  recoverRuntimeManagedProfileTransaction,
  rollbackRuntimeManagedProfileTransaction,
  type RuntimeManagedProfileTransaction
} from "./plugin-profile.js";
import {
  readPackagedTestPluginPath,
  resolveArkmePluginPathForLaunch,
  resolveDshBinPath,
  resolveManagedExtensionRestartPaths,
  resolvePnpmBinDirectory
} from "./runtime-path.js";
import {
  ensureDefaultWorkspace,
  loadLastWorkspace,
  resolveArkmeAppDataPath,
  resolveAppUpdateInstallReceiptPath,
  resolveDesktopPreferencesPath,
  resolveUserDataPath,
  saveLastWorkspace
} from "./settings.js";
import { createStatusPageUrl } from "./status-url.js";
import { DesktopAccountScopeTransitions } from "./desktop-account-scope-transition.js";
import { lockWindowTitle } from "./window-title-policy.js";
import { DesktopBranding, registerDesktopBrandingIpc, resolveBrandLocale } from "./desktop-branding.js";
import { createWindowsBadgeDotImage } from "./windows-badge-icon.js";
import {
  ElectronRuntimeManifestError,
  fetchElectronRuntimeManifest,
  verifyElectronRuntimePluginHealth,
  verifyStandaloneCoreHealth
} from "./runtime/client.js";
import {
  installElectronHarnessIntoRelease,
  installElectronPluginOnly,
  installElectronRuntimeRelease
} from "./runtime/installer.js";
import { RuntimeNetworkWaitingError } from "./runtime/download.js";
import {
  BadRuntimeReleaseBlockedError,
  ElectronRuntimeManager,
  isRetryableRuntimeStageError,
  type ResolvedElectronRuntime,
  type RuntimeInstallProgress
} from "./runtime/manager.js";
import {
  createCoalescedAsyncRenderer,
  createRuntimeProgressPageRenderer,
  RUNTIME_STATUS_PROGRESS_CHANNEL
} from "./runtime/progress-renderer.js";
import { readPackagedRuntimeServiceConfig } from "./runtime/service-config.js";
import {
  isDeterministicRuntimeArtifactError,
  runtimeArtifactFailureCode,
  RuntimePluginReadinessError
} from "./runtime/errors.js";
import {
  AUTOMATIC_UPDATE_CHECK_INTERVAL_MS,
  isAutomaticUpdateCheckEnabled,
  UPDATE_CHECK_ENABLED_ENV,
  withStartupUpdateCheckEnvironment
} from "./update-check-policy.js";


const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
const runtimeServiceConfig = readPackagedRuntimeServiceConfig(moduleDirectory);
const runtimeEnvironment = runtimeServiceConfig.environment;
const masChannel = isMasChannel(process.resourcesPath, app.isPackaged, process.mas === true);
const packagedLocalTest = app.isPackaged
  && existsSync(path.join(process.resourcesPath, "ARKME_TEST_PLUGIN.json"));
const startupEnvironment = withStartupUpdateCheckEnvironment(
  process.env,
  app.isPackaged,
  packagedLocalTest
);
process.env[UPDATE_CHECK_ENABLED_ENV] = startupEnvironment[UPDATE_CHECK_ENABLED_ENV] ?? "1";
const automaticUpdateChecksEnabled = isAutomaticUpdateCheckEnabled(process.env);
const appIdentity = resolveArkmeAppIdentity(runtimeEnvironment, packagedLocalTest, runtimeServiceConfig.migrationTest);
const statusHtmlPath = path.join(moduleDirectory, "ui", "status.html");
const statusPageUrl = pathToFileURL(statusHtmlPath).href;
let appName: string = appIdentity.appName;
const deepLinks = new ArkmeDeepLinkQueue();
app.setName(appName);
app.setAppUserModelId(appIdentity.appId);
const appDataPath = masChannel ? app.getPath("appData") : resolveArkmeAppDataPath(app.getPath("appData"), process.env.ARKME_APP_DATA_PATH);
app.setPath("appData", appDataPath);
// Share directory naming/layout; MAS keeps the OS-provided sandbox appData root.
app.setPath("userData", resolveUserDataPath(appDataPath, runtimeEnvironment, packagedLocalTest));
const masBookmarks = masChannel ? new MasBookmarks(path.join(app.getPath("userData"), "directory-bookmarks.json"), bookmark => { const stop = app.startAccessingSecurityScopedResource(bookmark); return () => stop(); }) : null;
app.once("will-quit", () => masBookmarks?.close());
const diagnosticLogPath = path.join(
  app.getPath("userData"),
  "logs",
  "desktop-startup.log"
);
const diagnosticLog = new RotatingLog(diagnosticLogPath);
const diagnosticLogReady = mkdir(path.dirname(diagnosticLogPath), { recursive: true });
void diagnosticLogReady.catch(() => undefined);

const processStartMs = Date.now();
const cachedDesktopComputerNamePromise = readDesktopComputerName().catch(() => "");

function redactDiagnosticUrl(rawUrl: string | undefined): string | undefined {
  if (rawUrl === undefined || rawUrl === "") return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "arkme:" || parsed.protocol === "arkme-test:") {
      if (parsed.hostname === "miniapp") return `${parsed.protocol}//miniapp/open`;
      if (parsed.hostname === "extensions" && parsed.pathname.startsWith("/share/")) {
        return `${parsed.protocol}//extensions/share`;
      }
      return `${parsed.protocol}//${parsed.hostname}${parsed.pathname}`;
    }
    if (parsed.hash.startsWith("#/arkme/miniapp")) {
      return `${parsed.origin}${parsed.pathname}#/arkme/miniapp`;
    }
    if (parsed.hash.startsWith("#/arkme/extensions/share/")) {
      return `${parsed.origin}${parsed.pathname}#/arkme/extensions/share`;
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

function formatDiagnosticLine(message: string, details?: unknown): string {
  const suffix = details === undefined
    ? ""
    : ` ${details instanceof Error ? details.stack ?? details.message : JSON.stringify(details)}`;
  return `${new Date().toISOString()} ${message}${suffix}\n`;
}

function logDiagnostic(message: string, details?: unknown): void {
  const line = formatDiagnosticLine(message, details);
  void diagnosticLogReady
    .then(() => {
      if (!diagnosticLog.destroyed && diagnosticLog.writableLength < diagnosticLog.writableHighWaterMark) diagnosticLog.write(line);
    })
    .catch(() => undefined);
}

function logDiagnosticSync(message: string, details?: unknown): void {
  try {
    mkdirSync(path.dirname(diagnosticLogPath), { recursive: true });
    appendFileSync(diagnosticLogPath, formatDiagnosticLine(message, details), { mode: 0o600 });
  } catch {}
}

function logUprightTiming(milestone: string, details?: Record<string, unknown>): void {
  logDiagnostic("upright-timing", {
    milestone,
    elapsedMs: Math.max(0, Date.now() - processStartMs),
    ...(details ?? {})
  });
}

registerProtocolClient();
const initialDeepLink = findArkmeDeepLink(process.argv, appIdentity.protocol);
if (initialDeepLink !== undefined) {
  deepLinks.push(initialDeepLink);
  logDiagnostic("deep-link-accepted", { source: "initial-argv" });
}

logDiagnostic("process-start", {
  argv: process.argv.map(arg => redactDiagnosticUrl(arg) ?? arg),
  execPath: process.execPath,
  platform: process.platform,
  arch: process.arch,
  packaged: app.isPackaged,
  automaticUpdateChecksEnabled,
  resourcesPath: process.resourcesPath
});

let mainWindow: BrowserWindow | null = null;
let macPointerWindowDrag: MacPointerWindowDrag | undefined;
let harnessAuthSession: HarnessAuthSession | null = null;
let harnessCookieInstaller: HarnessCookieInstaller | null = null;
const harnessPageReadiness = new HarnessPageReadiness();
let holdCandidateNavigation = false;
let deferredAccountScopeRelaunch = false;
let runtimeDataStore: RuntimeDataTransactionStore | null = null;
let runtimeResetInProgress = false;
let runtimeFailureVisible = false;
let runtimeRecoveryRequired = false;
let bufferedHarnessReadyState: Extract<HarnessState, {kind: "ready"}> | null = null;
const reportedWebBootFailures = new WeakSet<HarnessAuthSession>();
let webBootSupervisor: HarnessProcessSupervisor | null = null;
let controller: DesktopController | null = null;
let conversationQuitPrepared = false;
let activeHarnessOrigin: string | null = null;
let activeHarnessVersion: string | undefined;
let logPath = "";
let actionQueue: Promise<void> = Promise.resolve();
let directoryPickerBridge: DirectoryPickerBridge | null = null;
let desktopCapabilityBridge: DesktopCapabilityBridge | null = null;
const desktopSessionSelection = new DesktopSessionSelection();
let accountScopeStore: DshAccountScopeStore | null = null;
let activeAccountScope: DshAccountScopeLaunch | null = null;
let accountScopeChoices: DshAccountScopeChoice[] = [];
let accountScopeReady = false;
const accountScopeTransitions = new DesktopAccountScopeTransitions();
let accountScopeRelaunchScheduled = false;
let lastHarnessReadyState: Extract<HarnessState, { kind: "ready" }> | null = null;
let activeLaunchRuntime: LaunchRuntime | null = null;
let uprightShellMode = false;
let dshLazyMode = process.env.ARKME_DSH_LAZY === "1";
const dshWarmupScheduler = new DeferredDshWarmupScheduler();
const standaloneCoreCrashRecovery = new StandaloneCoreCrashRecoveryPolicy();
let standaloneCoreRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
type StandaloneCoreRecoveryState = "idle" | "scheduled" | "queued" | "running" | "exhausted";
let standaloneCoreRecoveryState: StandaloneCoreRecoveryState = "idle";
let standaloneCoreRecoveryGeneration = 0;
const mainRendererCrashRecovery = new StandaloneCoreCrashRecoveryPolicy();
let mainRendererRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
let mainRendererRecoveryTimerGeneration: number | null = null;
let mainRendererGone = false;
let mainRendererGoneGeneration = 0;
let appExitRequested = false;
let previousHarnessExitChecked = false;
let dshProfileRecoveredScope: string | null = null;
let nativeThemeListenerInstalled = false;
let standaloneCoreSupervisor: StandaloneCoreSupervisor | null = null;
let standaloneCorePluginPath: string | null = null;
let standaloneAuthAbort: AbortController | null = null;
let standaloneShellVerifiedUrl: string | null = null;
let standaloneShellReadiness: Promise<void> | null = null;
let standaloneShellReadinessAbort: AbortController | null = null;
let standaloneShellReadinessPending = false;
let standaloneShellDocumentGeneration = 0;
let standaloneCoreDshTargetBound = false;
let standaloneCoreDshTargetSeq = 0;
let dshBackgroundAuthSession: HarnessAuthSession | null = null;
let dshEngineStartPromise: Promise<void> | null = null;
let dshHarnessInstallPromise: Promise<void> | null = null;
let dshHarnessInstallAbort: AbortController | null = null;
let dshEngineGeneration = 0;
let pendingWorkspaceSelectionAfterDshReady = false;
let runtimeRefreshActive = false;
let runtimeRefreshOwnNavigation = false;
let unexpectedNavigationDuringRefresh = false;
let runtimeRefreshInFlight: Promise<RuntimeUpdateInPlaceRefreshResult> | null = null;
let runtimeRefreshAbort: AbortController | null = null;
let accountScopeOperationsInFlight = 0;
let deferredCoreCrashDuringRefresh: { code: number | null; signal: NodeJS.Signals | null } | null = null;
let deferredMainRendererCrashDuringRefresh: {
  readonly details: Electron.RenderProcessGoneDetails;
  readonly goneGeneration: number;
} | null = null;
let rendererPageStateGeneration = 0;
let activeRendererRefreshGuardLease: {
  readonly token: string;
  readonly documentGeneration: number;
  readonly webContentsId: number;
} | null = null;
let rendererRuntimePageState: RuntimeRefreshPageState = {
  status: "unknown",
  directRecordingBusy: false,
  pendingLocalRecordings: false
};
function resetRendererRuntimePageState(): void {
  rendererPageStateGeneration += 1;
  activeRendererRefreshGuardLease = null;
  rendererRuntimePageState = {
    status: "unknown",
    directRecordingBusy: false,
    pendingLocalRecordings: false
  };
}
const desktopPreferencesStore = new DesktopPreferenceStore(() => resolveDesktopPreferencesPath(app.getPath("userData")));
let desktopDshEngineState: DesktopDshEngineState = Object.freeze({
  upright: false,
  status: "ready",
  installed: true,
  lazy: false
});

function safeSendToWindow(
  window: BrowserWindow | null,
  channel: string,
  ...args: unknown[]
): boolean {
  if (
    window === null
    || window.isDestroyed()
    || window.webContents.isDestroyed()
    || window.webContents.isCrashed()
    || (window === mainWindow && mainRendererGone)
    || window.webContents.mainFrame == null
  ) {
    return false;
  }
  try {
    window.webContents.send(channel, ...args);
    return true;
  } catch {
    return false;
  }
}

function setDesktopDshEngineState(next: DesktopDshEngineState): void {
  desktopDshEngineState = Object.freeze(next);
  safeSendToWindow(mainWindow, "arkme-desktop-engine:state", desktopDshEngineState);
}

function navigateRendererToDshEngine(pendingAction?: "choose-workspace"): void {
  focusMainWindow();
  safeSendToWindow(mainWindow, "arkme-desktop-engine:navigate", {
    target: "harness",
    ...(pendingAction === undefined ? {} : { pendingAction })
  });
}

function harnessNodeModulesPath(runtime: LaunchRuntime | null): string | undefined {
  if (runtime === null || runtime.harnessInstalled === false) return undefined;
  if (runtime.release !== undefined) {
    return path.join(runtime.release.releasePath, "harness", "node_modules");
  }
  return path.resolve(runtime.arkmePluginPath, "..", "..");
}

ipcMain.on("arkme-desktop-engine:get-state", event => {
  event.returnValue = desktopDshEngineState;
});
ipcMain.handle("arkme-desktop-engine:start", async event => {
  if (!isCurrentAppUpdateSender(event)) return;
  if (runtimeRefreshActive) return;
  if (activeLaunchRuntime?.harnessInstalled !== true) return;
  await ensureBackgroundDshEngineStarted();
});
ipcMain.handle("arkme-desktop-engine:install-and-start", async event => {
  if (!isCurrentAppUpdateSender(event)) return;
  if (runtimeRefreshActive) return;
  await installAndStartBackgroundDshEngine();
});
ipcMain.handle("arkme-desktop-engine:cancel-install", async event => {
  if (!isCurrentAppUpdateSender(event)) return;
  cancelBackgroundDshHarnessInstall();
});
ipcMain.handle("arkme-desktop-engine:restart", async event => {
  if (!isCurrentAppUpdateSender(event)) return;
  if (runtimeRefreshActive) return;
  await restartBackgroundDshEngine();
});
ipcMain.handle("arkme-desktop-engine:repair-safe-mode", async event => {
  if (!isCurrentAppUpdateSender(event)) return;
  if (runtimeRefreshActive) return;
  await repairBackgroundDshEngineSafeMode();
});
ipcMain.handle("arkme-desktop-engine:set-lazy", async (event, value: unknown) => {
  if (!isCurrentAppUpdateSender(event)) return desktopDshEngineState;
  const nextLazy = value === true;
  desktopPreferencesStore.update({ dshLazyStartup: nextLazy });
  dshLazyMode = nextLazy;
  const harnessInstalled = activeLaunchRuntime?.harnessInstalled === true;
  if (dshLazyMode) {
    dshWarmupScheduler.cancel();
  }
  setDesktopDshEngineState({
    ...desktopDshEngineState,
    lazy: dshLazyMode,
    warmupScheduled: harnessInstalled && dshWarmupScheduler.isScheduled()
  });
  if (!runtimeRefreshActive && uprightShellMode && harnessInstalled && !dshLazyMode && desktopDshEngineState.status === "idle") {
    void ensureBackgroundDshEngineStarted();
  }
  return desktopDshEngineState;
});
let appUpdateController: ArkmeAppUpdateController | null = null;
let appQuitGuard: AppQuitGuard | null = null;
let quitRefreshGuardLeaseToken: string | null = null;
let allowMainWindowNativeClose = false;
let cancelMainWindowQuitConfirm: ((reason: "signal" | "prevented") => void) | null = null;
let desktopResumeGeneration = 0;
let desktopSuspended = false;
let lifecycleHooksInstalled = false;

let runtimeManager: ElectronRuntimeManager | null = null;
let renderRuntimeProgressPage: ReturnType<typeof createRuntimeProgressPageRenderer> | null = null;
let windowsBadgeDotImage: NativeImage | null = null;
let nativeBadgeInitialized = false;
let desktopNotificationPermission: DesktopNotificationPermissionState = Notification.isSupported()
  ? "default"
  : "unavailable";
const macNotificationPermissionReader = new MacNotificationPermissionReader(
  process.platform === "darwin" && app.isPackaged,
  undefined,
  result => { logDiagnostic("macos-notification-permission-query", result); }
);
let desktopLocationPermission: DesktopLocationPermissionService | null = null;
const runtimeProgressRenderer = createCoalescedAsyncRenderer<RuntimeInstallProgress>(async state => {
  await renderState(state, true).catch(error => logDiagnostic("runtime-progress-render-failed", error));
}, 100);

type AutomaticUpdateCheckSource = "startup" | "window-focus";

interface LaunchRuntime {
  dshBinPath: string;
  arkmePluginPath: string;
  standalonePluginPath: string;
  packageManagerBinPath: string;
  packageManagerCliPath: string;
  runtimeManaged: boolean;
  harnessInstalled: boolean;
  release?: ResolvedElectronRuntime;
}

interface HarnessLaunchPaths {
  userDataPath: string;
  settingsPath: string;
  dshHome: string;
  harnessLogPath: string;
  runtimeScopeRef: string;
  accountScopeRequired: boolean;
  localSessionStore?: {root: string; accountRef: string};
}

const desktopAccountScopes: DesktopAccountScopePort = {
  attest: async identity => await attestDesktopAccountScope(identity),
  prepare: async (identity, signal) => await prepareDesktopAccountScope(identity, signal),
  commit: async transitionRef => await commitDesktopAccountScope(transitionRef),
  abort: async transitionRef => await abortDesktopAccountScope(transitionRef)
};

const desktopNotifications = new DesktopNotificationCoordinator({
  getHarnessOrigin: () => activeHarnessOrigin,
  getWindow: notificationWindow,
  diagnostic: (event, details) => {
    logDiagnostic(`desktop-notification-${event}`, details);
    if (event === "notification_failed" && isMacNotificationsNotAllowedError(details.error)) {
      void refreshDesktopNotificationPermission("native-not-allowed");
    }
  },
  createNotification: options => (
    desktopNotificationCapability() ? createDesktopNativeNotification(options) : undefined
  )
});

let deviceLockSurfaces: DeviceLockSurfaces | undefined;
let deviceLockProtected = false;
let videoClipboard: DesktopVideoClipboard | undefined;
const videoClipboardSessions = new WeakMap<HarnessAuthSession, string>();
function videoClipboardSession(session: HarnessAuthSession): string {
  let key = videoClipboardSessions.get(session);
  if (!key) { key = randomUUID(); videoClipboardSessions.set(session, key); }
  return key;
}
const desktopDeviceLock = process.platform === "darwin" || process.platform === "win32" ? new DesktopDeviceLockOwner({
  store: new FileDeviceLockStore(path.join(app.getPath("userData"), "device-lock.json")),
  baseURL: runtimeServiceConfig.serviceBaseUrl,
  platform: process.platform === "darwin" ? "macos" : "windows",
  name: cachedDesktopComputerNamePromise,
  available: () => runDeviceAuthentication(deviceAuthExecutable(app.isPackaged ? process.resourcesPath : moduleDirectory), "--check"),
  authenticate: signal => runDeviceAuthentication(deviceAuthExecutable(app.isPackaged ? process.resourcesPath : moduleDirectory), "--authenticate", signal),
  changed: snapshot => {
    if (snapshot.locked || snapshot.sessionEnded) {
      videoClipboard?.invalidate();
      if (typeof docsMiniAppWindow !== "undefined") docsMiniAppWindow.closeAll();
    }
    if (snapshot.locked && !deviceLockProtected) desktopNotifications.closeVisibleNotifications();
    deviceLockProtected = snapshot.locked;
    deviceLockSurfaces?.update(snapshot);
  }
}) : undefined;

function createDesktopNativeNotification(
  { title, body }: { title: string; body: string }
): NativeNotification {
  const notification = new Notification(desktopDeviceLock?.protected ? { title: "即我已锁定", body: "解锁后查看新消息" } : { title, body });
  return {
    show: () => { notification.show(); },
    close: () => { notification.close(); },
    onClick: listener => { notification.once("click", listener); },
    onShow: listener => { notification.once("show", listener); },
    onFailed: listener => {
      notification.once("failed", (_event, error) => { listener(error); });
    },
    onClose: listener => { notification.once("close", listener); }
  };
}

const nativeBadges = new NativeBadgeCoordinator(createDesktopNativeBadgeAdapter<NativeImage>({
  platform: process.platform,
  setAppBadgeCount: count => app.setBadgeCount(count),
  setMacDockBadge: text => {
    if (app.dock === undefined) throw new Error("macOS Dock is unavailable");
    app.dock.setBadge(text);
  },
  linuxBadgeSupported: () => {
    const unityCheck = (app as typeof app & { isUnityRunning?: () => boolean }).isUnityRunning;
    return unityCheck?.call(app) === true;
  },
  getWindowsWindow: () => mainWindow,
  getWindowsDotImage: windowsBadgeDot,
  windowsDescription: "Arkme 有未读消息"
}));

const appUpdateNotices = new AppUpdateNoticeCoordinator({
  statusPageUrl,
  getHarnessOrigin: () => activeHarnessOrigin,
  getWindow: () => {
    const window = mainWindow;
    if (window === null || window.isDestroyed() || window.webContents.isDestroyed()) return null;
    return {
      webContentsId: window.webContents.id,
      getCurrentUrl: () => window.webContents.getURL(),
      send: (channel, snapshot) => { safeSendToWindow(window, channel, snapshot); }
    };
  },
  openExternal: async url => { await shell.openExternal(url); }
});
registerAppUpdateNoticeIpc({
  handle(channel, handler) { ipcMain.handle(channel, event => handler(appUpdateSender(event))); }
}, appUpdateNotices);
let installedAppVersionCode: number | undefined;
let startupPluginVersion: string | undefined;
let startupVersionReadGeneration = 0;
const startupDiagnostics = new StartupDiagnostics({
  directory: path.join(app.getPath("userData"), "startup-reports"),
  serviceOrigin: runtimeServiceConfig.serviceBaseUrl,
  enabled: app.isPackaged,
  metadata: () => ({
    version: app.getVersion(), build: installedAppVersionCode ?? 0,
    platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "unsupported",
    osVersion: osRelease(), architecture: process.arch,
    ...(activeHarnessVersion === undefined ? {} : {harnessVersion: activeHarnessVersion}),
    ...(startupPluginVersion === undefined ? {} : {pluginVersion: startupPluginVersion})
  })
});
ipcMain.on("arkme-app-update:app-version-code", event => {
  event.returnValue = appUpdateNotices.snapshot(appUpdateSender(event)) === null ? null : installedAppVersionCode ?? null;
});
ipcMain.on("arkme-app-update:app-version", event => {
  event.returnValue = appUpdateNotices.snapshot(appUpdateSender(event)) === null ? "" : app.getVersion();
});

let pendingRestartGuardRelease: (() => void) | null = null;
let runtimeTransientRetryTimer: ReturnType<typeof setTimeout> | null = null;

function clearRuntimeTransientRetryTimer(): void {
  if (runtimeTransientRetryTimer !== null) {
    clearTimeout(runtimeTransientRetryTimer);
    runtimeTransientRetryTimer = null;
  }
}

function releasePendingRestartGuard(): void {
  const release = pendingRestartGuardRelease;
  pendingRestartGuardRelease = null;
  release?.();
}

async function prepareDesktopSafeRestart(
  actionLabel = "重启更新"
): Promise<SharedDesktopRestartGateResult> {
  return await executeSafeDesktopRestartGate({
    isAccountScopeTransitionActive: () => accountScopeOperationsInFlight > 0 || accountScopeTransitions.active || accountScopeRelaunchScheduled,
    isDshHarnessInstallInFlight: () => dshHarnessInstallPromise !== null,
    isDshEngineStarting: () => dshEngineStartPromise !== null || desktopDshEngineState.status === "starting",
    hasOpenLongArticleWindows: () => longArticleWindows.size > 0,
    hasOpenConversationWindows: () => conversationWindows.size > 0,
    hasOpenMiniAppWindows: () => miniAppWindows.size > 0 || docsMiniAppWindow.isOpen(),
    isCallWindowVisible: () => callWindow.isVisible(),
    hasActiveHarnessRenderer: () => (
      uprightShellMode
      && standaloneCoreSupervisor?.info?.supportsInPlaceRefresh === true
      && standaloneShellVerifiedUrl !== null
      && activeHarnessOrigin !== null
      && mainWindow !== null
      && !mainWindow.isDestroyed()
      && !mainRendererGone
    ),
    getPageState: () => rendererRuntimePageState,
    prepareConversationWindowsToClose: () => conversationWindows.prepareToClose(),
    acquireRendererRefreshGuard: () => requestRendererRefreshGuard("acquire"),
    isRendererRefreshGuardValid: leaseToken => isRendererRefreshGuardLeaseValid(leaseToken),
    releaseRendererRefreshGuard: leaseToken => { void requestRendererRefreshGuard("release", 500, leaseToken).catch(() => undefined); }
  }, actionLabel);
}

const runtimeUpdateNotices = new RuntimeUpdateNoticeCoordinator({
  getHarnessOrigin: () => activeHarnessOrigin,
  getWindow: runtimeUpdateNoticeWindow,
  get applicationName() { return appName; },
  diagnostic: (event, details) => { logDiagnostic(`runtime-update-notice-${event}`, details); },
  createNotification: ({ title, body }) => {
    if (!Notification.isSupported()) return undefined;
    const notification = new Notification({ title, body });
    return {
      show: () => { notification.show(); },
      close: () => { notification.close(); },
      onClose: listener => { notification.once("close", listener); },
      onClick: listener => { notification.once("click", listener); },
      onFailed: listener => {
        notification.once("failed", (_event, error) => { listener(error); });
      }
    };
  },
  relaunch: () => { app.relaunch(); },
  quit: () => { app.quit(); },
  canRefreshInPlace: () => canRefreshRuntimeInPlace(),
  refreshInPlace: () => applyStagedRuntimeInPlace(),
  getActivePluginVersion: () => activeLaunchRuntime?.release?.manifest.artifacts.requiredPlugin.version ?? startupPluginVersion,
  getRefreshPolicy: () => runtimeManager?.getObservedRefreshPolicy(),
  prepareSafeRestart: async () => {
    const gate = await prepareDesktopSafeRestart("重启更新");
    if (!gate.ok) return gate;
    releasePendingRestartGuard();
    const releaseGuard = () => {
      if (pendingRestartGuardRelease === releaseGuard) {
        pendingRestartGuardRelease = null;
      }
      gate.releaseGuard();
    };
    pendingRestartGuardRelease = releaseGuard;
    return { ok: true, releaseGuard };
  },
  retryInstallation: () => { triggerManualRuntimeStageRetry(); }
});

registerRuntimeUpdateNoticeIpc({
  handle(channel, handler) {
    ipcMain.handle(channel, (event, value: unknown) => {
      if (
        (
          channel === RUNTIME_UPDATE_NOTICE_RESTART_CHANNEL
          || channel === RUNTIME_UPDATE_NOTICE_RESTART_APP_CHANNEL
          || channel === RUNTIME_UPDATE_NOTICE_RETRY_CHANNEL
        )
        && appUpdateNotices.isInstalling()
      ) return false;
      return handler({ senderFrame: event.senderFrame }, value);
    });
  }
}, runtimeUpdateNotices);

ipcMain.on(RUNTIME_UPDATE_NOTICE_PAGE_STATE_CHANNEL, (event, value: unknown) => {
  if (
    event.senderFrame === null
    || event.senderFrame !== event.sender.mainFrame
    || !isCurrentHarnessSender(event.sender.id, event.senderFrame.url)
  ) return;
  if (value === null || typeof value !== "object") return;
  const payload = value as { status?: unknown; directRecordingBusy?: unknown; pendingLocalRecordings?: unknown };
  const status = payload.status === "ready" || payload.status === "loading" || payload.status === "error"
    ? payload.status
    : "unknown";
  rendererRuntimePageState = {
    status,
    directRecordingBusy: payload.directRecordingBusy === true,
    pendingLocalRecordings: payload.pendingLocalRecordings === true
  };
});

function isRendererRefreshGuardLeaseValid(leaseToken: string): boolean {
  if (unexpectedNavigationDuringRefresh) return false;
  const lease = activeRendererRefreshGuardLease;
  const window = mainWindow;
  return lease !== null
    && lease.token === leaseToken
    && lease.documentGeneration === rendererPageStateGeneration
    && window !== null
    && !window.isDestroyed()
    && !window.webContents.isDestroyed()
    && !window.webContents.isCrashed()
    && window.webContents.id === lease.webContentsId;
}

async function requestRendererRefreshGuard(
  action: "acquire" | "release",
  timeoutMs = 1_500,
  explicitRequestId?: string
): Promise<RendererRefreshGuardResult> {
  if (action === "release") {
    if (
      activeRendererRefreshGuardLease !== null
      && (explicitRequestId === undefined || activeRendererRefreshGuardLease.token === explicitRequestId)
    ) {
      activeRendererRefreshGuardLease = null;
    }
  }
  const window = mainWindow;
  if (
    window === null
    || window.isDestroyed()
    || window.webContents.isDestroyed()
    || window.webContents.isCrashed()
    || window.webContents.mainFrame == null
    || !isCurrentHarnessSender(window.webContents.id, window.webContents.getURL())
  ) {
    return action === "release" ? { ok: true } : { ok: false, reason: "window-unavailable" };
  }
  const contents = window.webContents;
  const expectedSenderId = contents.id;
  const expectedDocGen = rendererPageStateGeneration;
  const requestId = explicitRequestId ?? randomUUID();
  return await new Promise<RendererRefreshGuardResult>(resolve => {
    let settled = false;
    const finish = (result: RendererRefreshGuardResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ipcMain.removeListener(RUNTIME_UPDATE_NOTICE_REFRESH_GUARD_REPLY_CHANNEL, onReply);
      try {
        contents.removeListener("render-process-gone", onGone);
        contents.removeListener("destroyed", onGone);
        contents.removeListener("did-start-navigation", onNav);
      } catch { /* ignore */ }
      resolve(result);
    };
    const cancelAcquireOnRenderer = () => {
      if (action === "acquire") {
        safeSendToWindow(window, RUNTIME_UPDATE_NOTICE_REFRESH_GUARD_CHANNEL, { requestId, action: "release" });
      }
    };
    const onGone = () => {
      finish(action === "release" ? { ok: true } : { ok: false, reason: "renderer-gone", leaseToken: requestId });
    };
    const onNav = (_event: unknown, _url: unknown, inPlace: unknown, mainFrame: unknown) => {
      if (mainFrame === true && inPlace !== true) {
        cancelAcquireOnRenderer();
        finish(action === "release" ? { ok: true } : { ok: false, reason: "document-navigated", leaseToken: requestId });
      }
    };
    const onReply = (event: Electron.IpcMainEvent, value: unknown) => {
      if (
        event.sender.id !== expectedSenderId
        || event.senderFrame === null
        || event.senderFrame !== event.sender.mainFrame
        || !isCurrentHarnessSender(event.sender.id, event.senderFrame.url)
        || rendererPageStateGeneration !== expectedDocGen
      ) return;
      if (value === null || typeof value !== "object") return;
      const payload = value as { requestId?: unknown; ok?: unknown; reason?: unknown };
      if (payload.requestId !== requestId) return;
      if (payload.ok === true) {
        if (action === "acquire") {
          activeRendererRefreshGuardLease = {
            token: requestId,
            documentGeneration: expectedDocGen,
            webContentsId: expectedSenderId
          };
        }
        finish({ ok: true, leaseToken: requestId });
      } else {
        finish({
          ok: false,
          leaseToken: requestId,
          ...(typeof payload.reason === "string" ? { reason: payload.reason } : {})
        });
      }
    };
    const timer = setTimeout(() => {
      cancelAcquireOnRenderer();
      finish(action === "release" ? { ok: true } : { ok: false, reason: "timeout", leaseToken: requestId });
    }, Math.max(50, timeoutMs));
    ipcMain.on(RUNTIME_UPDATE_NOTICE_REFRESH_GUARD_REPLY_CHANNEL, onReply);
    contents.on("render-process-gone", onGone);
    contents.on("destroyed", onGone);
    contents.on("did-start-navigation", onNav);
    if (!safeSendToWindow(window, RUNTIME_UPDATE_NOTICE_REFRESH_GUARD_CHANNEL, { requestId, action })) {
      finish(action === "release" ? { ok: true } : { ok: false, reason: "window-unavailable", leaseToken: requestId });
    }
  });
}

registerDesktopLocationIpc({
  handle(channel, handler) {
    ipcMain.handle(channel, (event, value: unknown) => handler({
      sender: { id: event.sender.id },
      senderFrame: event.senderFrame === null || event.senderFrame !== event.sender.mainFrame ? null : { url: event.senderFrame.url }
    }, value));
  }
}, {
  getActiveHarnessOrigin: () => activeHarnessOrigin,
  getMainWindow: () => {
    const window = mainWindow;
    if (window === null || window.isDestroyed()) return null;
    return {
      destroyed: false,
      focused: window.isFocused(),
      url: window.webContents.getURL(),
      webContentsId: window.webContents.id
    };
  },
  getLocationWindow: id => {
    if (!longArticleWindows.isActive(id) || longArticleWindows.context(id)?.surface !== "location") return null;
    const window = BrowserWindow.getAllWindows().find(value => value.webContents.id === id);
    if (!window || window.isDestroyed()) return null;
    return { destroyed: false, focused: window.isFocused(), url: window.webContents.getURL(), webContentsId: id };
  },
  getService: () => desktopLocationPermission,
  openSettings: async () => {
    if (process.platform !== "darwin") return false;
    await shell.openExternal(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices"
    );
    return true;
  },
  diagnostic: (event, details) => { logDiagnostic(`desktop-location-${event}`, details); }
});

ipcMain.handle(DESKTOP_NOTIFICATION_SHOW_CHANNEL, (event, request: unknown) => (
  desktopNotifications.show(event.senderFrame?.url ?? "", request)
));
ipcMain.on(DESKTOP_NOTIFICATION_READY_CHANNEL, event => {
  desktopNotifications.markHarnessReady(event.senderFrame?.url ?? "");
});
ipcMain.on(DESKTOP_NOTIFICATION_READY_V2_CHANNEL, (event, value: unknown) => {
  const senderUrl = currentHarnessMainFrameUrl(event);
  if (senderUrl === undefined) return;
  desktopNotifications.markReadyV2(
    senderUrl,
    value
  );
});
ipcMain.on(DESKTOP_NOTIFICATION_UNREADY_V2_CHANNEL, (event, value: unknown) => {
  const senderUrl = currentHarnessMainFrameUrl(event);
  if (senderUrl === undefined) return;
  desktopNotifications.markUnreadyV2(
    senderUrl,
    value
  );
});
ipcMain.on(DESKTOP_NOTIFICATION_RESULT_V2_CHANNEL, (event, value: unknown) => {
  const senderUrl = currentHarnessMainFrameUrl(event);
  if (senderUrl === undefined) return;
  desktopNotifications.completeV2(
    senderUrl,
    value
  );
});
ipcMain.on(DESKTOP_NOTIFICATION_PERMISSION_STATE_CHANNEL, (event, value: unknown) => {
  const permission = parseDesktopNotificationPermissionState(value);
  if (!isCurrentHarnessSender(event.sender.id, event.senderFrame?.url ?? event.sender.getURL())
    || permission === undefined) {
    event.returnValue = false;
    return;
  }
  setDesktopNotificationPermission(rendererReportedPermission(permission), "renderer-report");
  event.returnValue = true;
});
ipcMain.handle(DESKTOP_NOTIFICATION_OPEN_SETTINGS_CHANNEL, async event => {
  if (!isCurrentHarnessSender(event.sender.id, event.senderFrame?.url ?? event.sender.getURL())) return false;
  const settingsUrl = desktopNotificationSettingsUrl(process.platform, appIdentity.appId);
  if (settingsUrl === undefined) return false;
  try {
    await shell.openExternal(settingsUrl);
    return true;
  } catch {
    return false;
  }
});
ipcMain.handle(DESKTOP_NOTIFICATION_REFRESH_PERMISSION_CHANNEL, async event => {
  if (!isCurrentHarnessSender(event.sender.id, event.senderFrame?.url ?? event.sender.getURL())) {
    return "unavailable" satisfies DesktopNotificationPermissionState;
  }
  return await refreshDesktopNotificationPermission("renderer-refresh");
});
ipcMain.on("arkme:desktop-notification:window-foreground", event => {
  const window = mainWindow;
  event.returnValue = isCurrentAppUpdateSender(event) && window !== null && !window.isDestroyed()
    && window.isFocused() && window.isVisible() && !window.isMinimized()
    && (process.platform !== "darwin" || app.isActive());
});
ipcMain.on("arkme-desktop:attention-capabilities", event => {
  event.returnValue = {
    schemaVersion: 1,
    notificationShow: desktopNotificationCapability(),
    notificationPermission: desktopNotificationReportedPermission(),
    badgeMode: nativeBadges.mode
  };
});
ipcMain.on("arkme-device-lock:available", event => {
  event.returnValue = desktopDeviceLock?.snapshot().supported === true;
});
ipcMain.on("arkme-runtime:page-ready-nonce", event => {
  event.returnValue = harnessPageReadiness.nonce(appUpdateSender(event));
});
ipcMain.on("arkme-runtime:page-ready", (event, nonce: unknown) => {
  harnessPageReadiness.accept(appUpdateSender(event), nonce);
});
ipcMain.on("arkme-runtime:harness-version", event => {
  event.returnValue = activeHarnessVersion ?? null;
});

let installingUpdate = false;
if (process.platform === "win32" && app.isPackaged && appIdentity.appId === "cc.jiwo.arkme") {
  try { installingUpdate = focusWindowsUpdateWindow(); }
  catch (error) { logDiagnostic("update-window-detection-failed", error); }
}
const hasSingleInstanceLock = !installingUpdate && app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  registerApplicationLifecycle();
  // The supervisor can show a failure page before bootstrap finishes restoring
  // user data. Queue clicks behind that restore, including the final error page.
  // Register POSIX signal handlers after app.whenReady() so they override Electron's
  // native PostCreateMainMessageLoop SIGTERM/SIGINT handler instead of being replaced by it.
  actionQueue = app.whenReady().then(() => {
    if (typeof installProcessSignalHandlers === "function") installProcessSignalHandlers();
    return bootstrap();
  }).catch(showFatalBootstrapError);
}

function registerApplicationLifecycle(): void {
  appQuitGuard = createAppQuitGuard({
    stopHarness: context => stopHarnessForExit({ mode: context.mode, ...(context.signal ? { signal: context.signal } : {}) }),
    closeDirectoryPicker: closeDirectoryPickerForExit,
    closeDesktopCapabilities: closeDesktopCapabilitiesForExit,
    clearNativeBadge: clearNativeBadgeForExit,
    quitFallbackMs: 2_500,
    shouldArmQuitFallback: context => context.mode === "signal" || mainWindow === null || mainWindow.isDestroyed() || mainRendererGone,
    quit: () => app.quit(),
    forceExit: (reason, signal) => {
      forceKillChildProcessesForExit();
      disposeChildWindowsForExit();
      conversationQuitPrepared = true;
      logDiagnosticSync("app-quit-force-exit", {
        reason,
        signal: signal ?? null,
        standaloneCoreActive: standaloneCoreSupervisor !== null,
        harnessActive: controller !== null
      });
      app.exit(reason === "hard-timeout" ? 1 : signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 0);
    },
    onStopError: (error: unknown, context) => {
      releasePendingRestartGuard();
      logDiagnosticSync("app-quit-stop-error", {
        mode: context.mode,
        signal: context.signal ?? null,
        cancelled: error instanceof AppQuitCancelledError,
        error: error instanceof Error ? error.stack ?? error.message : String(error)
      });
      console.error("Failed to stop Harness cleanly", error);
    },
    onCloseError: (error: unknown) => {
      logDiagnosticSync("app-quit-directory-picker-close-failed", { error: error instanceof Error ? error.stack ?? error.message : String(error) });
      console.error("Failed to close directory picker bridge", error);
    },
    onDesktopCapabilitiesCloseError: (error: unknown) => {
      logDiagnosticSync("app-quit-desktop-capabilities-close-failed", { error: error instanceof Error ? error.stack ?? error.message : String(error) });
      console.error("Failed to close desktop capability bridge", error);
    },
    onBadgeClearError: (error: unknown) => {
      logDiagnosticSync("app-quit-badge-clear-failed", { error: error instanceof Error ? error.stack ?? error.message : String(error) });
      console.error("Failed to clear the native badge", error);
    },
    onSignalInterrupt: (signal) => {
      logDiagnosticSync("app-quit-signal-interrupt", { signal });
      cancelMainWindowQuitConfirm?.("signal");
      if (typeof longArticleWindows !== "undefined") longArticleWindows.forceCloseAll();
    },
    onHardTimeout: (context) => {
      forceKillChildProcessesForExit();
      disposeChildWindowsForExit();
      conversationQuitPrepared = true;
      logDiagnosticSync("app-quit-hard-timeout", {
        mode: context.mode,
        signal: context.signal ?? null,
        standaloneCoreActive: standaloneCoreSupervisor !== null,
        harnessActive: controller !== null
      });
    },
    onComplete: (context) => {
      logDiagnosticSync("app-quit-complete", { mode: context.mode, signal: context.signal ?? null });
    }
  });

  app.on("open-url", (event, url) => {
    event.preventDefault();
    const accepted = acceptDeepLink(url);
    logDiagnostic("deep-link-received", { source: "open-url", accepted });
  });

  app.on("second-instance", (_event, commandLine) => {
    const intent = findArkmeDeepLink(commandLine, appIdentity.protocol);
    if (intent !== undefined) {
      acceptDeepLinkIntent(intent);
      logDiagnostic("deep-link-accepted", { source: "second-instance" });
    }
    focusMainWindow();
  });

  app.on("activate", () => {
    void refreshDesktopNotificationPermission("app-activate");
    deviceLockSurfaces?.revealOnActivate(mainWindow);
  });

  app.on("window-all-closed", () => {
    app.quit();
  });

  app.on("before-quit", (event) => {
    clearRuntimeTransientRetryTimer();
    if (appQuitGuard?.isQuitting() !== true && typeof longArticleWindows !== "undefined" && longArticleWindows.requestQuit(() => app.quit())) {
      releasePendingRestartGuard();
      logDiagnostic("app-quit-deferred-long-article", { count: longArticleWindows.size });
      event.preventDefault();
      return;
    }
    startupDiagnostics.cancel();
    appQuitGuard?.handleBeforeQuit(event);
  });
  app.on("will-quit", () => {
    appQuitGuard?.notifyWillQuit();
    logDiagnosticSync("app-will-quit");
    externalAiBridge.dispose();
    desktopDeviceLock?.close();
    startupDiagnostics.shutdown();
    desktopLocationPermission?.dispose();
    desktopLocationPermission = null;
  });
}

let processSignalHandlersInstalled = false;
function installProcessSignalHandlers(): void {
  if (processSignalHandlersInstalled) return;
  processSignalHandlersInstalled = true;
  const handleProcessSignal = (signal: "SIGTERM" | "SIGINT"): void => {
    logDiagnosticSync("process-signal-received", { signal });
    clearRuntimeTransientRetryTimer();
    startupDiagnostics.cancel();
    if (appQuitGuard === null) {
      forceKillChildProcessesForExit();
      disposeChildWindowsForExit();
      conversationQuitPrepared = true;
      app.exit(signal === "SIGINT" ? 130 : 143);
      return;
    }
    appQuitGuard.handleSignal(signal);
  };
  process.on("SIGTERM", () => handleProcessSignal("SIGTERM"));
  process.on("SIGINT", () => handleProcessSignal("SIGINT"));
}

function isDshGenerationActive(expectedGeneration?: number): boolean {
  return expectedGeneration === undefined
    || (!appExitRequested && expectedGeneration === dshEngineGeneration);
}

function assertDshGenerationActive(expectedGeneration?: number): void {
  if (!isDshGenerationActive(expectedGeneration)) {
    throw new DshEngineLaunchCancelledError();
  }
}

function invalidateStandaloneShellReadiness(abortPending = true): void {
  standaloneShellDocumentGeneration += 1;
  standaloneShellVerifiedUrl = null;
  if (abortPending) {
    standaloneShellReadinessPending = false;
    standaloneShellReadinessAbort?.abort();
    standaloneShellReadinessAbort = null;
    standaloneShellReadiness = null;
  }
}

function clearStandaloneCoreDshTargetState(): void {
  standaloneCoreDshTargetSeq += 1;
  standaloneCoreDshTargetBound = false;
}

async function updateStandaloneCoreDshTarget(
  supervisor: StandaloneCoreSupervisor | null,
  origin: string | null,
  cookieHeader?: string,
  expectedAuthSession?: HarnessAuthSession | null,
  harnessNodeModules?: string
): Promise<{ applied: boolean; ok: boolean; seq: number }> {
  const seq = ++standaloneCoreDshTargetSeq;
  if (origin === null) {
    standaloneCoreDshTargetBound = false;
    if (supervisor === null) return { applied: true, ok: true, seq };
    const ok = await supervisor.setDshEngineTarget(null);
    return { applied: seq === standaloneCoreDshTargetSeq, ok, seq };
  }
  if (supervisor === null) {
    standaloneCoreDshTargetBound = false;
    return { applied: true, ok: false, seq };
  }
  const ok = await supervisor.setDshEngineTarget(
    origin,
    cookieHeader,
    harnessNodeModules ?? harnessNodeModulesPath(activeLaunchRuntime)
  ) === true;
  const stillCurrent = seq === standaloneCoreDshTargetSeq
    && standaloneCoreSupervisor === supervisor
    && (expectedAuthSession === undefined
      || (expectedAuthSession !== null
        && dshBackgroundAuthSession === expectedAuthSession
        && !expectedAuthSession.signal.aborted));
  if (!stillCurrent) {
    return { applied: false, ok: false, seq };
  }
  standaloneCoreDshTargetBound = ok;
  return { applied: true, ok, seq };
}

function harnessDownloadSizeBytes(runtime: LaunchRuntime | null): number | undefined {
  const size = runtime?.release?.manifest.artifacts.harness.size;
  return typeof size === "number" && Number.isFinite(size) && size > 0 ? size : undefined;
}

function buildNotInstalledDshEngineState(runtime: LaunchRuntime | null): DesktopDshEngineState {
  const downloadSizeBytes = harnessDownloadSizeBytes(runtime);
  return {
    upright: true,
    status: "not-installed",
    installed: false,
    lazy: dshLazyMode,
    warmupScheduled: false,
    ...(downloadSizeBytes === undefined ? {} : { downloadSizeBytes })
  };
}

function maybeLogUprightRenderReady(url: string): void {
  if (
    standaloneShellVerifiedUrl !== url
    || standaloneCoreSupervisor?.info?.url !== url
    || mainWindow === null
    || mainWindow.isDestroyed()
    || mainWindow.webContents.isCrashed()
  ) return;
  if (desktopDshEngineState.status === "failed") return;
  const steadyLazyIdle = dshLazyMode && desktopDshEngineState.status === "idle";
  if (activeLaunchRuntime?.release?.probation === true && !steadyLazyIdle) return;
  const dshBoundAndHealthy = desktopDshEngineState.status === "ready"
    && standaloneCoreDshTargetBound
    && dshBackgroundAuthSession !== null
    && !dshBackgroundAuthSession.signal.aborted;
  const steadyNotInstalled = desktopDshEngineState.status === "not-installed";
  if (dshBoundAndHealthy || steadyLazyIdle || steadyNotInstalled) {
    logDiagnostic("render-ready", { url });
  }
}

function armStandaloneShellReadiness(
  window: BrowserWindow,
  supervisor: StandaloneCoreSupervisor,
  sessionSignal: AbortSignal
): void {
  const readyUrl = supervisor.info?.url;
  if (readyUrl === undefined || window.isDestroyed()) return;
  const docGen = ++standaloneShellDocumentGeneration;
  standaloneShellVerifiedUrl = null;
  standaloneShellReadinessAbort?.abort();
  const readinessAbort = new AbortController();
  standaloneShellReadinessAbort = readinessAbort;
  standaloneShellReadinessPending = true;
  const readinessSignal = AbortSignal.any([sessionSignal, readinessAbort.signal]);
  const readiness = harnessPageReadiness.arm(window.webContents.id, readyUrl, readinessSignal);
  const verifiedReady = readiness.ready.then(
    () => {
      if (standaloneShellDocumentGeneration === docGen) {
        standaloneShellReadinessPending = false;
      }
      if (
        readinessSignal.aborted
        || standaloneCoreSupervisor !== supervisor
        || standaloneShellDocumentGeneration !== docGen
        || mainWindow === null
        || mainWindow.isDestroyed()
        || mainWindow.webContents.isCrashed()
      ) {
        throw new Error("Standalone shell document invalidated before readiness completed");
      }
      standaloneShellVerifiedUrl = readyUrl;
      logUprightTiming("standalone-shell-ready", { url: readyUrl });
      maybeLogUprightRenderReady(readyUrl);
    },
    error => {
      if (standaloneShellDocumentGeneration === docGen) {
        standaloneShellReadinessPending = false;
      }
      throw error;
    }
  );
  void verifiedReady.catch(() => undefined);
  standaloneShellReadiness = verifiedReady;
}

function handleMainFrameDocumentNavigation(url: string): void {
  const window = mainWindow;
  const webContentsId = window === null || window.isDestroyed() ? -1 : window.webContents.id;
  if (!uprightShellMode) {
    harnessPageReadiness.navigation(webContentsId);
    return;
  }
  const supervisor = standaloneCoreSupervisor;
  const sessionAbort = standaloneAuthAbort;
  let sameStandaloneOrigin = false;
  if (supervisor?.info !== null && supervisor?.info !== undefined) {
    try {
      sameStandaloneOrigin = new URL(url).origin === supervisor.info.origin;
    } catch {
      sameStandaloneOrigin = false;
    }
  }
  if (
    sameStandaloneOrigin
    && window !== null
    && !window.isDestroyed()
    && supervisor !== null
    && sessionAbort !== null
    && !sessionAbort.signal.aborted
  ) {
    if (standaloneShellReadinessPending) {
      harnessPageReadiness.navigation(webContentsId);
    } else {
      armStandaloneShellReadiness(window, supervisor, sessionAbort.signal);
    }
    return;
  }
  harnessPageReadiness.navigation(webContentsId);
  invalidateStandaloneShellReadiness();
}

function forceKillChildProcessesForExit(): void {
  try { standaloneCoreSupervisor?.forceKillNow(); } catch {}
  try { controller?.forceKillNow(); } catch {}
}

function disposeChildWindowsForExit(): void {
  try { if (typeof callWindow !== "undefined") callWindow.dispose(); } catch {}
  try { if (typeof conversationWindows !== "undefined") conversationWindows.closeAll(); } catch {}
  try { if (typeof longArticleWindows !== "undefined") longArticleWindows.forceCloseAll(); } catch {}
  try { if (typeof miniAppWindows !== "undefined") miniAppWindows.closeAll(); } catch {}
  try { if (typeof docsMiniAppWindow !== "undefined") docsMiniAppWindow.closeAll(); } catch {}
  try { if (typeof arkoQuickWindow !== "undefined") arkoQuickWindow.invalidate(); } catch {}
}

async function runBoundedExitStep(
  step: string,
  fn: () => Promise<unknown> | unknown,
  timeoutMs: number
): Promise<boolean> {
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      Promise.resolve().then(fn),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`step "${step}" timed out after ${String(timeoutMs)}ms`));
        }, timeoutMs);
        timer.unref?.();
      })
    ]);
    return true;
  } catch (error) {
    logDiagnosticSync("app-quit-step-error", {
      step,
      timedOut,
      timeoutMs,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      error: error instanceof Error ? error.stack ?? error.message : String(error)
    });
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function releaseQuitRefreshGuardLease(): void {
  if (quitRefreshGuardLeaseToken === null) return;
  const lease = quitRefreshGuardLeaseToken;
  quitRefreshGuardLeaseToken = null;
  void requestRendererRefreshGuard("release", 500, lease).catch(() => undefined);
}

async function confirmMainWindowCloseForQuit(): Promise<"closed" | "prevented" | "timeout" | "signal"> {
  if (appQuitGuard?.getMode() === "signal") return "signal";
  const window = mainWindow;
  if (
    window === null
    || window.isDestroyed()
    || mainRendererGone
    || window.webContents.isDestroyed()
    || window.webContents.isCrashed()
  ) {
    return "closed";
  }
  const contents = window.webContents;
  return await new Promise<"closed" | "prevented" | "timeout" | "signal">(resolve => {
    let settled = false;
    const finish = (outcome: "closed" | "prevented" | "timeout" | "signal") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cancelMainWindowQuitConfirm = null;
      if (outcome === "prevented") allowMainWindowNativeClose = false;
      try { window.removeListener("closed", onClosed); } catch {}
      try { contents.removeListener("render-process-gone", onClosed); } catch {}
      try { contents.removeListener("destroyed", onClosed); } catch {}
      if (outcome === "timeout") {
        try { if (!window.isDestroyed()) window.destroy(); } catch {}
      }
      resolve(outcome);
    };
    const onClosed = () => finish("closed");
    cancelMainWindowQuitConfirm = reason => finish(reason);
    const timer = setTimeout(() => finish("timeout"), 2_000);
    timer.unref?.();
    window.once("closed", onClosed);
    contents.once("render-process-gone", onClosed);
    contents.once("destroyed", onClosed);
    allowMainWindowNativeClose = true;
    try {
      window.close();
    } catch {
      finish("closed");
    }
  });
}

function isLiveDirectRecordingBusy(): boolean {
  return mainWindow !== null
    && !mainWindow.isDestroyed()
    && !mainRendererGone
    && rendererRuntimePageState.directRecordingBusy;
}

function cancelOrdinaryQuitForOpenConversationWindows(): never {
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && conversationWindows.isActive(win.webContents.id)) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
    }
    if (Notification.isSupported()) {
      new Notification({ title: appName, body: "请先关闭独立会话窗口，再退出应用。" }).show();
    }
  } catch {}
  logDiagnosticSync("app-quit-deferred-conversation-open", { count: conversationWindows.size });
  throw new AppQuitCancelledError("仍有独立会话窗口未关闭，已保留窗口");
}

async function stopHarnessForExit(options?: { mode?: "update" | "quit" | "signal"; signal?: NodeJS.Signals }): Promise<void> {
  const mode = options?.mode ?? "update";
  const isStrictUpdate = mode === "update";
  const isSignal = mode === "signal";
  const startedAt = Date.now();
  if (isStrictUpdate) {
    if (longArticleWindows.size > 0) throw new Error("请先保存并关闭长文窗口，再重试更新或退出");
    await conversationWindows.prepareToClose();
    desktopSessionSelection.invalidate();
    await desktopSessionSelection.flush();
    if (longArticleWindows.size > 0) throw new Error("请先保存并关闭长文窗口，再重试更新或退出");
    appExitRequested = true;
  } else if (isSignal) {
    logDiagnosticSync("app-quit-started", { mode, signal: options?.signal ?? null });
    if (typeof longArticleWindows !== "undefined") longArticleWindows.forceCloseAll();
    await runBoundedExitStep("conversation-prepare-close", () => conversationWindows.prepareToClose(), 1_500);
    desktopSessionSelection.invalidate();
    await runBoundedExitStep("session-selection-flush", () => desktopSessionSelection.flush(), 500);
    appExitRequested = true;
    disposeChildWindowsForExit();
    conversationQuitPrepared = true;
  } else {
    logDiagnosticSync("app-quit-started", { mode, signal: options?.signal ?? null });
    if (isLiveDirectRecordingBusy()) {
      logDiagnosticSync("app-quit-deferred-direct-recording", rendererRuntimePageState);
      throw new AppQuitCancelledError("录音正在进行或仍有未保存的录音数据，已保留窗口");
    }
    if (typeof conversationWindows !== "undefined" && conversationWindows.size > 0) {
      cancelOrdinaryQuitForOpenConversationWindows();
    }
    await runBoundedExitStep("session-selection-flush", () => desktopSessionSelection.flush(), 1_000);
    let recordingGuardOk = false;
    if (mainWindow !== null && !mainWindow.isDestroyed() && !mainRendererGone) {
      const guard = await requestRendererRefreshGuard("acquire", 1_500);
      if (guard.ok) {
        recordingGuardOk = true;
        quitRefreshGuardLeaseToken = guard.leaseToken ?? null;
      } else if (guard.reason === "recording-busy") {
        logDiagnosticSync("app-quit-aborted-recording-guard", guard);
        throw new AppQuitCancelledError("录音正在进行或仍有未保存的录音数据，已保留窗口");
      } else {
        logDiagnosticSync("app-quit-recording-guard-skipped", guard);
      }
    }
    try {
      let prepareTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          conversationWindows.prepareToClose(),
          new Promise<never>((_resolve, reject) => {
            prepareTimer = setTimeout(() => {
              reject(new ConversationDraftSaveError(new Error("conversation-prepare-close timed out after 5500ms"), true));
            }, 5_500);
            prepareTimer.unref?.();
          })
        ]);
      } catch (error) {
        // Ordinary quit never discards unconfirmed drafts (crashed windows retire automatically);
        // SIGTERM still overrides via bounded signal shutdown in AppQuitGuard.
        logDiagnosticSync("app-quit-aborted-draft-save-failed", {
          timedOut: error instanceof ConversationDraftSaveError ? error.timedOut : false,
          error: error instanceof Error ? error.stack ?? error.message : String(error)
        });
        throw new AppQuitCancelledError(
          error instanceof Error ? error.message : "草稿保存失败或超时，已保留窗口",
          error
        );
      } finally {
        if (prepareTimer !== undefined) clearTimeout(prepareTimer);
      }
      if (typeof conversationWindows !== "undefined" && conversationWindows.size > 0) {
        cancelOrdinaryQuitForOpenConversationWindows();
      }
      if (typeof conversationWindows !== "undefined" && conversationWindows.hasActiveSubmissions()) {
        logDiagnosticSync("app-quit-deferred-conversation-submission");
        throw new AppQuitCancelledError("独立会话正在发送消息，已保留窗口");
      }
      if (typeof longArticleWindows !== "undefined" && longArticleWindows.size > 0) {
        logDiagnosticSync("app-quit-deferred-long-article-open", { count: longArticleWindows.size });
        throw new AppQuitCancelledError("仍有长文编辑窗口未关闭，已保留窗口");
      }
      if (!recordingGuardOk && isLiveDirectRecordingBusy()) {
        logDiagnosticSync("app-quit-deferred-direct-recording", rendererRuntimePageState);
        throw new AppQuitCancelledError("录音正在进行或仍有未保存的录音数据，已保留窗口");
      }
      // Confirm mainWindow beforeunload BEFORE destroying child windows or stopping Core/Harness.
      const unloadOutcome = await confirmMainWindowCloseForQuit();
      if (unloadOutcome === "prevented") {
        logDiagnosticSync("app-quit-aborted-main-beforeunload");
        throw new AppQuitCancelledError("主窗口阻止卸载，已保留应用运行");
      }
      if (unloadOutcome === "timeout") {
        logDiagnosticSync("app-quit-main-beforeunload-timeout");
      }
    } catch (error) {
      releaseQuitRefreshGuardLease();
      throw error;
    }
    // Commit synchronously after the final draft flush so no extra IPC wait widens the edit gap.
    desktopSessionSelection.invalidate();
    appExitRequested = true;
    disposeChildWindowsForExit();
    conversationQuitPrepared = true;
  }
  runtimeRefreshAbort?.abort();
  const pendingRefresh = runtimeRefreshInFlight;
  dshWarmupScheduler.cancel();
  if (standaloneCoreRecoveryTimer !== null) {
    clearTimeout(standaloneCoreRecoveryTimer);
    standaloneCoreRecoveryTimer = null;
  }
  standaloneCoreRecoveryState = "idle";
  standaloneCoreRecoveryGeneration += 1;
  if (mainRendererRecoveryTimer !== null) {
    clearTimeout(mainRendererRecoveryTimer);
    mainRendererRecoveryTimer = null;
    mainRendererRecoveryTimerGeneration = null;
  }
  try {
    pendingWorkspaceSelectionAfterDshReady = false;
    dshEngineGeneration += 1;
    dshHarnessInstallAbort?.abort();
    dshHarnessInstallAbort = null;
    standaloneAuthAbort?.abort();
    standaloneAuthAbort = null;
    const pendingInstall = dshHarnessInstallPromise;
    const pendingStart = dshEngineStartPromise;
    if (isStrictUpdate) {
      if (pendingRefresh !== null) {
        await pendingRefresh.catch(() => undefined);
      }
      if (controller !== null) {
        await controller.stop("quit").catch(() => undefined);
      }
      if (pendingInstall !== null) {
        await pendingInstall.catch(() => undefined);
      }
      if (pendingStart !== null) {
        await pendingStart;
      }
      if (controller !== null) {
        await controller.stop("quit");
        controller = null;
      }
      dshBackgroundAuthSession = null;
      dshEngineStartPromise = null;
      clearStandaloneCoreDshTargetState();
      invalidateStandaloneShellReadiness();
      await standaloneCoreSupervisor?.stop();
      standaloneCoreSupervisor = null;
      standaloneCorePluginPath = null;
      await harnessCookieInstaller?.idle();
      if (typeof disposeChildWindowsForExit === "function") disposeChildWindowsForExit();
      else {
        if (typeof callWindow !== "undefined") callWindow.dispose();
        if (typeof conversationWindows !== "undefined") conversationWindows.closeAll();
        if (typeof longArticleWindows !== "undefined") longArticleWindows.forceCloseAll();
        if (typeof miniAppWindows !== "undefined") miniAppWindows.closeAll();
        if (typeof docsMiniAppWindow !== "undefined") docsMiniAppWindow.closeAll();
        if (typeof arkoQuickWindow !== "undefined") arkoQuickWindow.invalidate();
      }
      conversationQuitPrepared = true;
      return;
    }

    const stopTimeoutMs = isSignal ? 6_500 : 7_000;
    const asyncWaitTimeoutMs = isSignal ? 500 : 1_500;
    const refreshTask = pendingRefresh !== null
      ? runBoundedExitStep("runtime-refresh-drain", () => pendingRefresh.catch(() => undefined), asyncWaitTimeoutMs)
      : Promise.resolve(true);
    const stopControllerTask = (async () => {
      if (controller !== null) {
        const initialController = controller;
        await runBoundedExitStep("harness-stop-initial", () => initialController.stop("quit"), stopTimeoutMs);
      }
      if (pendingInstall !== null) {
        await runBoundedExitStep("harness-install-drain", () => pendingInstall.catch(() => undefined), asyncWaitTimeoutMs);
      }
      if (pendingStart !== null) {
        await runBoundedExitStep("harness-start-drain", () => pendingStart.catch(() => undefined), asyncWaitTimeoutMs);
      }
      if (controller !== null) {
        const finalController = controller;
        const stopped = await runBoundedExitStep("harness-stop-final", () => finalController.stop("quit"), stopTimeoutMs);
        if (stopped && controller === finalController) controller = null;
      }
    })();
    const stopStandaloneTask = (async () => {
      const supervisor = standaloneCoreSupervisor;
      if (supervisor === null) return;
      const stopped = await runBoundedExitStep("standalone-core-stop", () => supervisor.stop(), stopTimeoutMs);
      if (stopped && standaloneCoreSupervisor === supervisor) {
        standaloneCoreSupervisor = null;
        standaloneCorePluginPath = null;
      }
    })();
    await Promise.all([refreshTask, stopControllerTask, stopStandaloneTask]);
    dshBackgroundAuthSession = null;
    dshEngineStartPromise = null;
    clearStandaloneCoreDshTargetState();
    invalidateStandaloneShellReadiness();
    if (harnessCookieInstaller !== null) {
      await runBoundedExitStep("cookie-installer-idle", () => harnessCookieInstaller!.idle(), isSignal ? 500 : 1_000);
    }
    logDiagnosticSync("app-quit-harness-stopped", {
      mode,
      signal: options?.signal ?? null,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      standaloneCoreActive: standaloneCoreSupervisor !== null,
      harnessActive: controller !== null
    });
  } catch (error) {
    if (!isStrictUpdate) {
      logDiagnosticSync("app-quit-stop-unexpected-error", {
        mode,
        signal: options?.signal ?? null,
        error: error instanceof Error ? error.stack ?? error.message : String(error)
      });
      return;
    }
    if (typeof appQuitGuard !== "undefined" && appQuitGuard?.isQuitting() === true) {
      throw error;
    }
    appExitRequested = false;
    if (uprightShellMode) {
      const message = error instanceof Error ? error.message : String(error);
      await standaloneCoreSupervisor?.setDshEngineTarget(null).catch(() => undefined);
      const installed = activeLaunchRuntime?.harnessInstalled !== false;
      const downloadSizeBytes = installed ? undefined : harnessDownloadSizeBytes(activeLaunchRuntime);
      const quarantined = desktopDshEngineState.quarantinedPackages;
      setDesktopDshEngineState({
        upright: true,
        status: "failed",
        installed,
        failureStage: installed ? "start" : "install",
        lazy: dshLazyMode,
        warmupScheduled: false,
        error: message,
        ...(downloadSizeBytes === undefined ? {} : { downloadSizeBytes }),
        ...(quarantined === undefined ? {} : { quarantinedPackages: quarantined })
      });
    }
    throw error;
  }
}

async function closeDirectoryPickerForExit(): Promise<void> {
  const bridge = directoryPickerBridge;
  directoryPickerBridge = null;
  await bridge?.close();
}

async function closeDesktopCapabilitiesForExit(): Promise<void> {
  const bridge = desktopCapabilityBridge;
  desktopCapabilityBridge = null;
  await bridge?.close();
}

function restoreDesktopLifecycleAfterCancelledExit(): boolean {
  if (typeof appQuitGuard !== "undefined" && appQuitGuard !== null && appQuitGuard.restoreGuardedQuit() === false) {
    if (typeof logDiagnosticSync === "function") logDiagnosticSync("app-update-rollback-skipped-quit-in-progress");
    return false;
  }
  if (typeof releasePendingRestartGuard === "function") releasePendingRestartGuard();
  appExitRequested = false;
  conversationQuitPrepared = false;
  if (uprightShellMode && controller === null) {
    if (activeLaunchRuntime?.harnessInstalled === false) {
      setDesktopDshEngineState(buildNotInstalledDshEngineState(activeLaunchRuntime));
      return true;
    }
    const quarantined = desktopDshEngineState.quarantinedPackages;
    setDesktopDshEngineState({
      upright: true,
      status: "idle",
      installed: true,
      lazy: dshLazyMode,
      warmupScheduled: false,
      ...(quarantined === undefined ? {} : { quarantinedPackages: quarantined })
    });
  }
  return true;
}

function clearNativeBadgeForExit(): void {
  nativeBadges.clearNative();
}

function registerProtocolClient(): void {
  const defaultApp = Boolean((process as NodeJS.Process & { defaultApp?: boolean }).defaultApp);
  const registration = createProtocolClientRegistration(
    defaultApp,
    process.execPath,
    process.argv[1] === undefined ? undefined : path.resolve(process.argv[1]),
    appIdentity.protocol
  );
  const registered = "executable" in registration
    ? app.setAsDefaultProtocolClient(registration.scheme, registration.executable, registration.args)
    : app.setAsDefaultProtocolClient(registration.scheme);
  if (!registered) logDiagnostic("protocol-registration-failed", { scheme: registration.scheme });
}

function acceptDeepLink(raw: string): boolean {
  const intent = parseArkmeDeepLink(raw, appIdentity.protocol);
  if (intent === undefined) return false;
  acceptDeepLinkIntent(intent);
  return true;
}

function acceptDeepLinkIntent(intent: ArkmeDeepLinkIntent): void {
  deepLinks.push(intent);
  if (app.isReady()) enqueueAction(deliverPendingDeepLink);
}

function focusMainWindow(): void {
  const window = mainWindow;
  if (window === null || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

async function deliverPendingDeepLink(): Promise<void> {
  const intent = deepLinks.peek();
  const window = mainWindow;
  if (intent === undefined || activeHarnessOrigin === null || window === null || window.isDestroyed()) return;
  if (
    uprightShellMode
    && standaloneCoreSupervisor !== null
    && standaloneAuthAbort !== null
    && !standaloneAuthAbort.signal.aborted
  ) {
    armStandaloneShellReadiness(window, standaloneCoreSupervisor, standaloneAuthAbort.signal);
  }
  await window.loadURL(createDeepLinkHarnessUrl(activeHarnessOrigin, intent));
  deepLinks.markDelivered(intent);
  focusMainWindow();
}

async function ensurePreviousHarnessExitedOnce(userDataPath: string): Promise<void> {
  if (previousHarnessExitChecked) return;
  await assertPreviousHarnessExited(path.join(userDataPath, "runtime-process.json"));
  previousHarnessExitChecked = true;
}

async function ensureDshProfileRecoveredForScope(dshHome: string): Promise<void> {
  if (dshProfileRecoveredScope === dshHome) return;
  await recoverRuntimeManagedProfileTransaction(dshHome, runtimeEnvironment);
  dshProfileRecoveredScope = dshHome;
}

function scheduleDeferredDshWarmup(): void {
  dshWarmupScheduler.cancel();
  if (activeLaunchRuntime?.harnessInstalled === false) return;
  if (!uprightShellMode || dshLazyMode || appExitRequested || runtimeRefreshActive) return;
  if (desktopDshEngineState.status === "ready" || dshEngineStartPromise !== null) return;
  const probationActive = activeLaunchRuntime?.release?.probation === true;
  const quarantined = desktopDshEngineState.quarantinedPackages;
  setDesktopDshEngineState({
    upright: true,
    status: "idle",
    installed: true,
    lazy: dshLazyMode,
    warmupScheduled: true,
    ...(quarantined === undefined ? {} : { quarantinedPackages: quarantined })
  });
  logUprightTiming("dsh-warmup-scheduled", { delayMs: UPRIGHT_DSH_WARMUP_DELAY_MS, probation: probationActive });
  dshWarmupScheduler.schedule(UPRIGHT_DSH_WARMUP_DELAY_MS, () => {
    if (activeLaunchRuntime?.harnessInstalled === false) return;
    if (!uprightShellMode || dshLazyMode || appExitRequested || runtimeRefreshActive) return;
    const stillProbation = activeLaunchRuntime?.release?.probation === true;
    logUprightTiming("dsh-warmup-triggered", { probation: stillProbation });
    void ensureBackgroundDshEngineStarted();
  });
}

async function bootstrap(manualRetry = false): Promise<void> {
  dshWarmupScheduler.cancel();
  if (standaloneCoreRecoveryTimer !== null) {
    clearTimeout(standaloneCoreRecoveryTimer);
    standaloneCoreRecoveryTimer = null;
  }
  standaloneCoreRecoveryState = "idle";
  standaloneCoreRecoveryGeneration += 1;
  if (mainRendererRecoveryTimer !== null) {
    clearTimeout(mainRendererRecoveryTimer);
    mainRendererRecoveryTimer = null;
    mainRendererRecoveryTimerGeneration = null;
  }
  if (manualRetry) {
    appExitRequested = false;
    conversationQuitPrepared = false;
    standaloneCoreCrashRecovery.reset();
    mainRendererCrashRecovery.reset();
    previousHarnessExitChecked = false;
    dshProfileRecoveredScope = null;
  }
  if (desktopDeviceLock !== undefined && deviceLockSurfaces === undefined) {
    deviceLockSurfaces = new DeviceLockSurfaces(desktopDeviceLock, path.join(moduleDirectory, "device-lock-preload.cjs"), path.join(moduleDirectory, "ui", "device-lock.html"));
    void desktopDeviceLock.initialize();
  }
  startupDiagnostics.begin();
  activeHarnessVersion = undefined;
  startupPluginVersion = undefined;
  startupVersionReadGeneration++;
  logDiagnostic("bootstrap-start");
  logUprightTiming("bootstrap-start", { manualRetry });
  if (desktopBranding.snapshot() === null) desktopBranding.setLocale(resolveBrandLocale(app.getLocale()));
  if (!lifecycleHooksInstalled) {
    lifecycleHooksInstalled = true;
    powerMonitor.on("suspend", () => {
      desktopSuspended = true;
      logDiagnostic("system-suspend", { resumeGeneration: desktopResumeGeneration });
    });
    powerMonitor.on("resume", () => {
      desktopSuspended = false;
      desktopResumeGeneration += 1;
      logDiagnostic("system-resume", { resumeGeneration: desktopResumeGeneration });
    });
  }
  // Never block first-frame window open waiting on macOS notification permission probes.
  void refreshDesktopNotificationPermission("bootstrap").catch(error => {
    logDiagnostic("desktop-notification-permission-refresh-failed", error);
  });
  desktopLocationPermission ??= new DesktopLocationPermissionService({
    platform: process.platform,
    createMacDriver: createMacCoreLocationDriver,
    diagnostic: (event, error) => { logDiagnostic(`desktop-location-${event}`, error); }
  });
  if (mainWindow === null) createMainWindow();
  const userDataPath = app.getPath("userData");
  const [currentVersionCode, desktopPreferences] = await Promise.all([
    readAppVersionCode(path.join(app.getAppPath(), "package.json")),
    Promise.resolve(desktopPreferencesStore.read()),
    desktopCapabilityBridge === null
      ? startDesktopCapabilityBridge({
        notifications: desktopNotifications,
        notificationSupported: desktopNotificationCapability,
        badges: nativeBadges,
        imageProcessor: createElectronDesktopImageProcessor(),
        lifecycle: () => ({ resumeGeneration: desktopResumeGeneration, suspended: desktopSuspended }),
        accountScopes: desktopAccountScopes,
        ...(desktopDeviceLock === undefined ? {} : { deviceLock: desktopDeviceLock })
      }).then(bridge => {
        desktopCapabilityBridge = bridge;
        logDiagnostic("desktop-capability-bridge-started", { badgeMode: nativeBadges.mode });
      })
      : Promise.resolve(),
    directoryPickerBridge === null
      ? startDirectoryPickerBridge(showDirectoryDialog).then(bridge => {
        directoryPickerBridge = bridge;
      })
      : Promise.resolve()
  ]);
  dshLazyMode = resolveEffectiveDshLazyMode(process.env.ARKME_DSH_LAZY, desktopPreferences.dshLazyStartup);
  installedAppVersionCode = currentVersionCode;
  if (!nativeBadgeInitialized) {
    nativeBadgeInitialized = true;
    nativeBadges.clearNative();
  }
  let [runtime] = await Promise.all([
    resolveLaunchRuntime(userDataPath, currentVersionCode, manualRetry),
    appUpdateController === null
      ? installAppUpdateController(currentVersionCode)
      : Promise.resolve()
  ]);
  checkAppUpdateIfStale("startup");
  await configureAccountScopeForRuntime(userDataPath, runtime);
  lastHarnessReadyState = null;
  const accountScope = activeAccountScope;
  if (accountScope === null) throw new Error("DSH account scope is unavailable");
  logPath = diagnosticLogPath;
  logDiagnostic("runtime-paths", { userDataPath, ...runtime, statusHtmlPath });
  const canUseUpright = process.env.ARKME_UPRIGHT_SHELL !== "0"
    && hasStandaloneCoreBundle(runtime.standalonePluginPath);
  if (canUseUpright) {
    uprightShellMode = true;
    activeLaunchRuntime = runtime;
    const launchPaths = accountScopeLaunchPaths(userDataPath, accountScope);
    if (!runtime.harnessInstalled) {
      setDesktopDshEngineState(buildNotInstalledDshEngineState(runtime));
      runtime = await launchUprightPluginOnlyRuntime(runtime, launchPaths);
      activeLaunchRuntime = runtime;
      if (!runtime.harnessInstalled) {
        finishRuntimeBootstrap(accountScope.logPath);
        return;
      }
      if (hasStandaloneCoreBundle(runtime.standalonePluginPath)) {
        setDesktopDshEngineState({
          upright: true,
          status: "idle",
          installed: true,
          lazy: dshLazyMode,
          warmupScheduled: !dshLazyMode
        });
        runtime = await launchUprightStandaloneCoreWithLazyProbation(runtime, launchPaths);
        activeLaunchRuntime = runtime;
        finishRuntimeBootstrap(accountScope.logPath);
        scheduleDeferredDshWarmup();
        return;
      }
    } else {
      setDesktopDshEngineState({
        upright: true,
        status: "idle",
        installed: true,
        lazy: dshLazyMode,
        warmupScheduled: !dshLazyMode
      });
      runtime = await launchUprightStandaloneCoreWithLazyProbation(runtime, launchPaths);
      activeLaunchRuntime = runtime;
      finishRuntimeBootstrap(accountScope.logPath);
      scheduleDeferredDshWarmup();
      return;
    }
  }
  uprightShellMode = false;
  setActiveRuntimeOwnsDesktopTheme(false);
  await ensurePreviousHarnessExitedOnce(userDataPath);
  await ensureDshProfileRecoveredForScope(accountScope.dshHome);
  setDesktopDshEngineState({ upright: false, status: "ready", installed: true, lazy: false, warmupScheduled: false });
  runtime = await launchHarnessRuntime(runtime, accountScopeLaunchPaths(userDataPath, accountScope));
  activeLaunchRuntime = runtime;
  if (deferredAccountScopeRelaunch && !holdCandidateNavigation) {
    deferredAccountScopeRelaunch = false;
    scheduleAccountScopeRelaunch();
  }
  finishRuntimeBootstrap(accountScope.logPath);
}

function scheduleMainRendererRecovery(details: { reason?: string; exitCode?: number }): void {
  const crashedWindow = mainWindow;
  if (appExitRequested || crashedWindow === null || crashedWindow.isDestroyed()) return;
  const crashedGeneration = mainRendererGoneGeneration;
  if (mainRendererRecoveryTimer !== null) {
    if (mainRendererRecoveryTimerGeneration === crashedGeneration) return;
    clearTimeout(mainRendererRecoveryTimer);
    mainRendererRecoveryTimer = null;
    mainRendererRecoveryTimerGeneration = null;
  }
  const decision = mainRendererCrashRecovery.recordCrash();
  if (decision.allow) {
    logDiagnostic("main-renderer-recovering", {
      attempt: decision.attempt,
      delayMs: decision.delayMs,
      reason: details.reason,
      exitCode: details.exitCode
    });
    mainRendererRecoveryTimerGeneration = crashedGeneration;
    mainRendererRecoveryTimer = setTimeout(() => {
      mainRendererRecoveryTimer = null;
      mainRendererRecoveryTimerGeneration = null;
      enqueueAction(() => recoverMainRenderer(crashedWindow, crashedGeneration));
    }, decision.delayMs);
    return;
  }
  logDiagnostic("main-renderer-recovery-exhausted", {
    recentCount: decision.recentCount,
    reason: details.reason,
    exitCode: details.exitCode
  });
  enqueueAction(async () => {
    if (
      appExitRequested
      || !mainRendererGone
      || mainWindow === null
      || mainWindow !== crashedWindow
      || mainWindow.isDestroyed()
      || mainRendererGoneGeneration !== crashedGeneration
    ) return;
    await renderFailure(
      new Error(`界面渲染进程连续异常退出（reason=${String(details.reason ?? "unknown")}），请点击重试恢复。`),
      true
    );
  });
}

async function recoverMainRenderer(
  expectedWindow?: BrowserWindow,
  expectedGeneration?: number
): Promise<void> {
  if (appExitRequested || !mainRendererGone) return;
  const window = mainWindow;
  if (window === null || window.isDestroyed()) return;
  if (expectedWindow !== undefined && window !== expectedWindow) return;
  if (expectedGeneration !== undefined && mainRendererGoneGeneration !== expectedGeneration) return;
  try {
    if (uprightShellMode) {
      const supervisor = standaloneCoreSupervisor;
      const sessionAbort = standaloneAuthAbort;
      const coreUrl = supervisor?.info?.url;
      if (
        supervisor !== null
        && coreUrl !== undefined
        && standaloneCorePluginPath !== null
        && sessionAbort !== null
        && !sessionAbort.signal.aborted
      ) {
        const goneGen = mainRendererGoneGeneration;
        armStandaloneShellReadiness(window, supervisor, sessionAbort.signal);
        await window.loadURL(coreUrl);
        if (mainRendererGoneGeneration === goneGen && !window.isDestroyed() && !window.webContents.isCrashed()) {
          mainRendererGone = false;
        }
        logDiagnostic("main-renderer-recovered", { mode: "upright", url: coreUrl });
        return;
      }
      if (
        standaloneCoreRecoveryState === "scheduled"
        || standaloneCoreRecoveryState === "queued"
        || standaloneCoreRecoveryState === "running"
      ) {
        return;
      }
      if (standaloneCoreRecoveryState === "exhausted") {
        if (runtimeFailureVisible) {
          await renderFailure(new Error("即我核心服务暂不可用，请点击重试恢复。"), true);
        }
        return;
      }
      if (runtimeFailureVisible) {
        await renderFailure(new Error("即我核心服务暂不可用，请点击重试恢复。"), true);
        return;
      }
      if (activeLaunchRuntime !== null && activeAccountScope !== null) {
        await recoverUprightStandaloneCore();
        return;
      }
      await renderFailure(new Error("即我核心服务暂不可用，请点击重试恢复。"), true);
      return;
    }
    if (lastHarnessReadyState !== null && harnessAuthSession !== null && !harnessAuthSession.signal.aborted) {
      const goneGen = mainRendererGoneGeneration;
      await renderState(lastHarnessReadyState);
      if (mainRendererGoneGeneration === goneGen && !window.isDestroyed() && !window.webContents.isCrashed()) {
        mainRendererGone = false;
      }
      logDiagnostic("main-renderer-recovered", { mode: "harness", url: lastHarnessReadyState.url });
      return;
    }
    await bootstrap(false);
  } catch (error) {
    logDiagnostic("main-renderer-recovery-failed", error);
    await renderFailure(error, true);
  }
}

async function recoverUprightStandaloneCore(expectedRecoveryGeneration?: number): Promise<void> {
  if (appExitRequested || !uprightShellMode || runtimeRefreshActive) return;
  if (standaloneCoreRecoveryState === "exhausted") return;
  if (
    expectedRecoveryGeneration !== undefined
    && standaloneCoreRecoveryGeneration !== expectedRecoveryGeneration
  ) return;
  const runtime = activeLaunchRuntime;
  const scope = activeAccountScope;
  if (runtime === null || scope === null) {
    if (standaloneCoreRecoveryState === "queued") standaloneCoreRecoveryState = "idle";
    return;
  }
  standaloneCoreRecoveryState = "running";
  try {
    if (activeHarnessOrigin !== null) {
      // Drain unsaved drafts from any still-live editors while activeHarnessOrigin still authorizes them.
      await conversationWindows.prepareToClose();
  arkoQuickWindow.invalidate();
    }
    if (appExitRequested || !uprightShellMode) return;
    if (!hasStandaloneCoreBundle(runtime.standalonePluginPath)) {
      await cancelAndStopBackgroundDshEngine("restart");
      if (appExitRequested) return;
      uprightShellMode = false;
      await bootstrap(true);
      return;
    }
    await startUprightStandaloneCore(runtime, accountScopeLaunchPaths(app.getPath("userData"), scope));
    logDiagnostic("upright-standalone-core-recovered");
  } catch (error) {
    logDiagnostic("upright-standalone-core-recovery-failed", error);
    await renderFailure(error, true);
  } finally {
    if (standaloneCoreRecoveryState === "running") {
      standaloneCoreRecoveryState = "idle";
    }
  }
}

interface UprightStandaloneLaunchOptions {
  readonly preferredPort?: number;
  readonly initialRouteUrl?: string;
  readonly previousOrigin?: string | null;
  readonly validateProbationAlways?: boolean;
  readonly abortOnUnexpectedNavigation?: boolean;
  readonly signal?: AbortSignal;
}

function throwIfRefreshCancelled(signal?: AbortSignal): void {
  if (signal === undefined) return;
  if (signal.aborted || appExitRequested || runtimeResetInProgress || appUpdateNotices.isInstalling()) {
    throw new InPlaceRefreshCancelledError();
  }
}

function throwIfUnexpectedRefreshNavigation(options?: UprightStandaloneLaunchOptions): void {
  if (options?.abortOnUnexpectedNavigation === true && unexpectedNavigationDuringRefresh) {
    throw new InPlaceRefreshCancelledError("页面在刷新期间发生意外导航，已取消本次刷新");
  }
}

async function stopStandaloneCoreAfterFailureStrict(): Promise<void> {
  const sup = standaloneCoreSupervisor;
  if (sup !== null) {
    // Propagate stop errors and keep handle intact if child exit cannot be confirmed (R2).
    await sup.stop();
  }
  if (standaloneCoreSupervisor === sup) {
    standaloneCoreSupervisor = null;
    standaloneCorePluginPath = null;
  }
  clearStandaloneCoreDshTargetState();
  invalidateStandaloneShellReadiness();
  standaloneAuthAbort?.abort();
  standaloneAuthAbort = null;
}

function scheduleStandaloneCoreCrashRecovery(details: {
  code: number | null;
  signal: NodeJS.Signals | null;
}): void {
  if (appExitRequested || !uprightShellMode || standaloneCoreSupervisor !== null) return;
  // Preserve activeHarnessOrigin until conversationWindows.prepareToClose() drains drafts.
  const recoveryGen = ++standaloneCoreRecoveryGeneration;
  const decision = standaloneCoreCrashRecovery.recordCrash();
  if (decision.allow) {
    standaloneCoreRecoveryState = "scheduled";
    logDiagnostic("upright-standalone-core-restarting", {
      attempt: decision.attempt,
      delayMs: decision.delayMs
    });
    standaloneCoreRecoveryTimer = setTimeout(() => {
      standaloneCoreRecoveryTimer = null;
      if (
        appExitRequested
        || !uprightShellMode
        || standaloneCoreRecoveryState !== "scheduled"
        || standaloneCoreRecoveryGeneration !== recoveryGen
      ) return;
      standaloneCoreRecoveryState = "queued";
      enqueueAction(() => recoverUprightStandaloneCore(recoveryGen));
    }, decision.delayMs);
    return;
  }
  standaloneCoreRecoveryState = "exhausted";
  logDiagnostic("upright-standalone-core-recovery-exhausted", {
    recentCount: decision.recentCount
  });
  enqueueAction(async () => {
    if (
      appExitRequested
      || !uprightShellMode
      || standaloneCoreRecoveryState !== "exhausted"
      || standaloneCoreRecoveryGeneration !== recoveryGen
      || standaloneCoreSupervisor !== null
    ) return;
    await renderFailure(
      new Error(`即我核心服务连续异常退出（code=${String(details.code)}, signal=${String(details.signal)}），请点击重试恢复。`),
      true
    );
  });
}

async function navigateWindowForStandaloneLaunch(
  window: BrowserWindow,
  targetUrl: string,
  signal?: AbortSignal
): Promise<void> {
  if (window.isDestroyed() || window.webContents.isDestroyed()) return;
  const mode = resolveStandaloneLaunchNavigationMode(
    window.webContents.getURL(),
    targetUrl,
    window.webContents.isCrashed()
  );
  if (mode === "load") {
    await window.loadURL(targetUrl);
    return;
  }
  if (mode === "hash-then-reload") {
    // Update the fragment first so reloadIgnoringCache() fetches the exact target URL.
    await window.loadURL(targetUrl);
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
  }
  const contents = window.webContents;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      try {
        contents.removeListener("did-finish-load", onFinish);
        contents.removeListener("did-fail-load", onFail);
        contents.removeListener("render-process-gone", onGone);
        contents.removeListener("destroyed", onDestroyed);
      } catch { /* ignore */ }
      if (error !== undefined) reject(error);
      else resolve();
    };
    const onFinish = () => { finish(); };
    const onFail = (
      _event: Electron.Event,
      errorCode: number,
      errorDescription: string,
      _validatedURL: string,
      isMainFrame: boolean
    ) => {
      if (!isMainFrame) return;
      finish(new Error(`ERR_LOAD_FAILED (${String(errorCode)}): ${errorDescription}`));
    };
    const onGone = (_event: Electron.Event, details: Electron.RenderProcessGoneDetails) => {
      finish(new Error(`Renderer process gone during reload: ${details.reason}`));
    };
    const onDestroyed = () => { finish(new Error("Window destroyed during reload")); };
    const onAbort = () => { finish(new InPlaceRefreshCancelledError()); };
    if (signal?.aborted) {
      finish(new InPlaceRefreshCancelledError());
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    contents.on("did-finish-load", onFinish);
    contents.on("did-fail-load", onFail);
    contents.on("render-process-gone", onGone);
    contents.on("destroyed", onDestroyed);
    contents.reloadIgnoringCache();
  });
}

async function startUprightStandaloneCore(
  runtime: LaunchRuntime,
  paths: HarnessLaunchPaths,
  options?: UprightStandaloneLaunchOptions
): Promise<void> {
  throwIfRefreshCancelled(options?.signal);
  throwIfUnexpectedRefreshNavigation(options);
  if (standaloneCoreRecoveryTimer !== null) {
    clearTimeout(standaloneCoreRecoveryTimer);
    standaloneCoreRecoveryTimer = null;
  }
  standaloneCoreRecoveryGeneration += 1;
  standaloneCoreRecoveryState = "running";
  if (mainRendererRecoveryTimer !== null) {
    clearTimeout(mainRendererRecoveryTimer);
    mainRendererRecoveryTimer = null;
    mainRendererRecoveryTimerGeneration = null;
  }
  try {
    invalidateStandaloneShellReadiness();
    clearStandaloneCoreDshTargetState();
    standaloneAuthAbort?.abort();
    standaloneAuthAbort = null;
    await standaloneCoreSupervisor?.stop();
    standaloneCoreSupervisor = null;
    standaloneCorePluginPath = null;
    throwIfRefreshCancelled(options?.signal);
    throwIfUnexpectedRefreshNavigation(options);

    const { coreEntryPath } = standaloneCoreAssetPaths(runtime.standalonePluginPath);
    startupPluginVersion = runtime.release?.manifest.artifacts.requiredPlugin.version;
    const versionReadGeneration = ++startupVersionReadGeneration;
    if (startupPluginVersion === undefined) {
      void readFile(path.join(runtime.standalonePluginPath, "package.json"), "utf8").then(text => {
        const metadata = JSON.parse(text) as { version?: unknown };
        if (versionReadGeneration === startupVersionReadGeneration && typeof metadata.version === "string") {
          startupPluginVersion = metadata.version;
        }
      }).catch(() => undefined);
    }
    const desktopComputerName = await cachedDesktopComputerNamePromise;
    if (appExitRequested || (typeof appQuitGuard !== "undefined" && appQuitGuard?.isQuitting() === true)) {
      throw new InPlaceRefreshCancelledError();
    }
    throwIfRefreshCancelled(options?.signal);
    throwIfUnexpectedRefreshNavigation(options);
    const harnessModulesDir = harnessNodeModulesPath(runtime);
    const supervisor = new StandaloneCoreSupervisor({
      execPath: process.execPath,
      entryPath: coreEntryPath,
      environment: runtimeEnvironment,
      dshHome: paths.dshHome,
      logPath: path.join(path.dirname(paths.harnessLogPath), "standalone-core.log"),
      ...(options?.preferredPort === undefined ? {} : { preferredPort: options.preferredPort }),
      inheritedEnv: {
        ...startupEnvironment,
        ARKME_APP_VERSION: app.getVersion(),
        ...(desktopComputerName ? { ARKME_DESKTOP_COMPUTER_NAME: desktopComputerName } : {}),
        ...(harnessModulesDir ? { ARKME_HARNESS_NODE_MODULES: harnessModulesDir } : {}),
        ...pluginHostEnvironment(masChannel, !app.isPackaged || packagedLocalTest ? paths.userDataPath : undefined),
        ...(paths.accountScopeRequired ? {
          ARKME_ACCOUNT_SCOPE_REQUIRED: "1",
          ARKME_DSH_RUNTIME_SCOPE_REF: paths.runtimeScopeRef
        } : {}),
        ...(runtime.runtimeManaged || masChannel ? { ARKME_RUNTIME_MANAGED: "1" } : {}),
        ...(runtime.release === undefined ? {} : { ARKME_RUNTIME_RELEASE_ID: runtime.release.releaseId })
      },
      ...(directoryPickerBridge === null ? {} : { directoryPickerBridge }),
      ...(desktopCapabilityBridge === null ? {} : { desktopCapabilityBridge }),
      onExit: details => {
        if (supervisor !== standaloneCoreSupervisor) return;
        logDiagnostic("upright-standalone-core-exited", details);
        clearStandaloneCoreDshTargetState();
        invalidateStandaloneShellReadiness();
        standaloneCoreSupervisor = null;
        standaloneCorePluginPath = null;
        standaloneAuthAbort?.abort();
        standaloneAuthAbort = null;
        harnessAuthSession = null;
        if (appExitRequested || !uprightShellMode) return;
        if (runtimeRefreshActive) {
          deferredCoreCrashDuringRefresh = details;
          return;
        }
        scheduleStandaloneCoreCrashRecovery(details);
      }
    });
    standaloneCoreSupervisor = supervisor;
    let ready: Awaited<ReturnType<StandaloneCoreSupervisor["start"]>> | undefined;
    try {
      ready = await supervisor.start();
      throwIfRefreshCancelled(options?.signal);
      throwIfUnexpectedRefreshNavigation(options);
      logDiagnostic("upright-standalone-core-ready", { url: ready.url, port: ready.port, pid: ready.pid });
      logUprightTiming("standalone-core-ready", { port: ready.port, pid: ready.pid });

      if (dshBackgroundAuthSession !== null && !dshBackgroundAuthSession.signal.aborted) {
        const authSession = dshBackgroundAuthSession;
        const dshOrigin = new URL(authSession.url).origin;
        await updateStandaloneCoreDshTarget(supervisor, dshOrigin, harnessCookieHeader(authSession), authSession);
      }
      throwIfRefreshCancelled(options?.signal);
      throwIfUnexpectedRefreshNavigation(options);

      const abort = new AbortController();
      standaloneAuthAbort = abort;
      harnessAuthSession = {
        url: ready.url,
        cookie: { name: "arkme_standalone", value: "1", path: "/", httpOnly: true, sameSite: "strict" },
        signal: abort.signal
      };
      activeHarnessOrigin = ready.origin;
      setActiveRuntimeOwnsDesktopTheme(pluginSupportsDesktopThemePreference(runtime.standalonePluginPath));
      const window = mainWindow;
      if (window !== null && !window.isDestroyed()) {
        const goneGen = mainRendererGoneGeneration;
        armStandaloneShellReadiness(window, supervisor, abort.signal);
        const intent = deepLinks.peek();
        const targetUrl = intent !== undefined
          ? createDeepLinkHarnessUrl(ready.url, intent)
          : options?.initialRouteUrl !== undefined
            ? resolveInPlaceRefreshUrl(options.initialRouteUrl, options.previousOrigin ?? null, ready.origin)
            : ready.url;
        throwIfUnexpectedRefreshNavigation(options);
        const ownRefreshNav = runtimeRefreshActive;
        if (ownRefreshNav) runtimeRefreshOwnNavigation = true;
        try {
          await navigateWindowForStandaloneLaunch(window, targetUrl, options?.signal);
        } finally {
          if (ownRefreshNav) runtimeRefreshOwnNavigation = false;
        }
        throwIfRefreshCancelled(options?.signal);
        throwIfUnexpectedRefreshNavigation(options);
        if (mainRendererGoneGeneration === goneGen && !window.isDestroyed() && !window.webContents.isCrashed()) {
          mainRendererGone = false;
        }
        if (intent !== undefined) deepLinks.markDelivered(intent);
        runtimeFailureVisible = false;
        startupDiagnostics.cancel();
        logUprightTiming("standalone-shell-loaded", { url: ready.url });
        if (!window.isVisible()) {
          window.show();
          logUprightTiming("window-shown", { trigger: "post-load" });
        }
      }
      if (standaloneCoreSupervisor === supervisor) {
        standaloneCorePluginPath = runtime.standalonePluginPath;
      }
    } catch (error) {
      if (
        standaloneCoreSupervisor === supervisor
        && (ready === undefined || error instanceof InPlaceRefreshCancelledError)
      ) {
        await stopStandaloneCoreAfterFailureStrict();
      }
      throw error;
    }
  } finally {
    if (standaloneCoreRecoveryState === "running") {
      standaloneCoreRecoveryState = "idle";
    }
  }
}

async function launchUprightPluginOnlyRuntime(
  initialRuntime: LaunchRuntime,
  paths: HarnessLaunchPaths,
  reloadingBadRelease = false,
  options?: UprightStandaloneLaunchOptions
): Promise<LaunchRuntime> {
  let runtime = initialRuntime;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const attemptOptions = attempt === 0 || options === undefined
      ? options
      : { ...options, abortOnUnexpectedNavigation: false };
    let candidateCompleted = false;
    try {
      throwIfRefreshCancelled(attemptOptions?.signal);
      throwIfUnexpectedRefreshNavigation(attemptOptions);
      await startUprightStandaloneCore(runtime, paths, attemptOptions);
      throwIfRefreshCancelled(attemptOptions?.signal);
      throwIfUnexpectedRefreshNavigation(attemptOptions);
      if (runtime.release?.probation === true) {
        const coreOrigin = standaloneCoreSupervisor?.info?.origin;
        if (coreOrigin === undefined) {
          throw new Error("Standalone core origin is unavailable for candidate validation");
        }
        await verifyStandaloneCoreHealth(
          coreOrigin,
          runtime.release.manifest.artifacts.requiredPlugin.version,
          fetch
        );
        throwIfRefreshCancelled(attemptOptions?.signal);
        throwIfUnexpectedRefreshNavigation(attemptOptions);
        const verifiedUrl = await verifyUprightStandaloneShellReady();
        throwIfRefreshCancelled(attemptOptions?.signal);
        throwIfUnexpectedRefreshNavigation(attemptOptions);
        if (runtimeManager === null) throw new Error("Runtime manager unavailable");
        await runtimeManager.completeCandidate(runtime.release.releaseId, {
          assertCanCommit: () => {
            throwIfRefreshCancelled(attemptOptions?.signal);
            throwIfUnexpectedRefreshNavigation(attemptOptions);
          }
        });
        candidateCompleted = true;
        logDiagnostic("runtime-plugin-only-candidate-complete", { releaseId: runtime.release.releaseId });
        runtime = launchRuntimeFromRelease({ ...runtime.release, probation: false });
        activeLaunchRuntime = runtime;
        maybeLogUprightRenderReady(verifiedUrl);
        if (standaloneCoreSupervisor === null || standaloneCoreSupervisor.info === null) {
          throw new Error("Standalone core exited while completing candidate");
        }
      }
      return runtime;
    } catch (error) {
      await stopStandaloneCoreAfterFailureStrict();
      if (
        error instanceof InPlaceRefreshCancelledError
        || runtime.release?.probation !== true
        || runtimeManager === null
        || candidateCompleted
      ) {
        throw error;
      }
      const failedReleaseId = runtime.release.releaseId;
      const reason = error instanceof Error ? error.message : String(error);
      const artifactFailure = isDeterministicRuntimeArtifactError(error);
      const fallback = artifactFailure
        ? await runtimeManager.quarantineCandidate({
          code: runtimeArtifactFailureCode(error),
          reason
        }, failedReleaseId)
        : await runtimeManager.rollbackCandidate({
          phase: error instanceof RuntimePluginReadinessError ? "plugin-health" : "harness-start",
          scope: error instanceof RuntimePluginReadinessError ? "artifact" : "unknown",
          code: error instanceof RuntimePluginReadinessError ? error.code : "STANDALONE_CORE_START_FAILED",
          reason
        }, failedReleaseId);
      if (fallback === undefined) {
        if (artifactFailure || reloadingBadRelease) {
          throw new BadRuntimeReleaseBlockedError(
            failedReleaseId,
            runtimeEnvironment,
            reason
          );
        }
        throw error;
      }
      runtime = launchRuntimeFromRelease(fallback);
      activeLaunchRuntime = runtime;
      logDiagnostic("runtime-plugin-only-candidate-rollback", { failed: failedReleaseId, fallback: fallback.releaseId });
      if (runtime.harnessInstalled || !hasStandaloneCoreBundle(runtime.standalonePluginPath)) {
        return runtime;
      }
      setDesktopDshEngineState(buildNotInstalledDshEngineState(runtime));
    }
  }
  throw new Error("Standalone plugin-only fallback could not be started");
}

async function verifyUprightStandaloneShellReady(): Promise<string> {
  const supervisor = standaloneCoreSupervisor;
  const expectedUrl = supervisor?.info?.url;
  if (supervisor === null || expectedUrl === undefined) {
    throw new Error("Standalone core is unavailable");
  }
  const window = mainWindow;
  if (window === null || window.isDestroyed() || window.webContents.isCrashed()) {
    throw new Error("Standalone shell renderer is unavailable");
  }
  if (standaloneShellVerifiedUrl !== expectedUrl) {
    const pending = standaloneShellReadiness;
    if (pending === null) {
      throw new Error("Standalone shell page readiness was not verified");
    }
    await pending;
  }
  if (
    standaloneCoreSupervisor !== supervisor
    || standaloneShellVerifiedUrl !== expectedUrl
    || mainWindow === null
    || mainWindow.isDestroyed()
    || mainWindow.webContents.isCrashed()
  ) {
    throw new Error("Standalone shell renderer did not remain ready");
  }
  return expectedUrl;
}

/**
 * Starts Standalone Core for a full-runtime Upright boot. When `dshLazyMode` is
 * enabled on a candidate release (`probation === true`), validates Standalone
 * Core + shell readiness, rolls back immediately if Standalone Core itself is
 * broken, and otherwise clears `candidateAttemptedAt` so Harness probation is
 * deferred until the user actually starts Harness without false rollback.
 */
async function launchUprightStandaloneCoreWithLazyProbation(
  initialRuntime: LaunchRuntime,
  paths: HarnessLaunchPaths,
  reloadingBadRelease = false,
  options?: UprightStandaloneLaunchOptions
): Promise<LaunchRuntime> {
  const shouldValidateProbation = initialRuntime.release?.probation === true
    && (dshLazyMode || options?.validateProbationAlways === true);
  if (!shouldValidateProbation) {
    await startUprightStandaloneCore(initialRuntime, paths, options);
    return initialRuntime;
  }
  let runtime = initialRuntime;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const attemptOptions = attempt === 0 || options === undefined
      ? options
      : { ...options, abortOnUnexpectedNavigation: false };
    try {
      throwIfRefreshCancelled(attemptOptions?.signal);
      throwIfUnexpectedRefreshNavigation(attemptOptions);
      await startUprightStandaloneCore(runtime, paths, attemptOptions);
      throwIfRefreshCancelled(attemptOptions?.signal);
      throwIfUnexpectedRefreshNavigation(attemptOptions);
      if (runtime.release?.probation === true) {
        const coreOrigin = standaloneCoreSupervisor?.info?.origin;
        if (coreOrigin === undefined) {
          throw new Error("Standalone core origin is unavailable for lazy candidate validation");
        }
        await verifyStandaloneCoreHealth(
          coreOrigin,
          runtime.release.manifest.artifacts.requiredPlugin.version,
          fetch
        );
        throwIfRefreshCancelled(attemptOptions?.signal);
        throwIfUnexpectedRefreshNavigation(attemptOptions);
        const verifiedUrl = await verifyUprightStandaloneShellReady();
        throwIfRefreshCancelled(attemptOptions?.signal);
        throwIfUnexpectedRefreshNavigation(attemptOptions);
        if (dshLazyMode && runtimeManager !== null) {
          await runtimeManager.deferCandidateTrialUntilHarnessStart(runtime.release.releaseId, {
            assertCanCommit: () => {
              throwIfRefreshCancelled(attemptOptions?.signal);
              throwIfUnexpectedRefreshNavigation(attemptOptions);
            }
          });
          throwIfRefreshCancelled(attemptOptions?.signal);
          throwIfUnexpectedRefreshNavigation(attemptOptions);
          logDiagnostic("runtime-lazy-candidate-harness-deferred", { releaseId: runtime.release.releaseId });
          maybeLogUprightRenderReady(verifiedUrl);
        }
        if (standaloneCoreSupervisor === null || standaloneCoreSupervisor.info === null) {
          throw new Error("Standalone core exited before lazy candidate validation finalized");
        }
      }
      return runtime;
    } catch (error) {
      await stopStandaloneCoreAfterFailureStrict();
      if (
        error instanceof InPlaceRefreshCancelledError
        || runtime.release?.probation !== true
        || runtimeManager === null
      ) {
        throw error;
      }
      const failedReleaseId = runtime.release.releaseId;
      const reason = error instanceof Error ? error.message : String(error);
      const artifactFailure = isDeterministicRuntimeArtifactError(error);
      const fallback = artifactFailure
        ? await runtimeManager.quarantineCandidate({
          code: runtimeArtifactFailureCode(error),
          reason
        }, failedReleaseId)
        : await runtimeManager.rollbackCandidate({
          phase: error instanceof RuntimePluginReadinessError ? "plugin-health" : "harness-start",
          scope: error instanceof RuntimePluginReadinessError ? "artifact" : "unknown",
          code: error instanceof RuntimePluginReadinessError ? error.code : "STANDALONE_CORE_START_FAILED",
          reason
        }, failedReleaseId);
      if (fallback === undefined) {
        if (artifactFailure || reloadingBadRelease) {
          throw new BadRuntimeReleaseBlockedError(failedReleaseId, runtimeEnvironment, reason);
        }
        throw error;
      }
      runtime = launchRuntimeFromRelease(fallback);
      activeLaunchRuntime = runtime;
      logDiagnostic("runtime-lazy-candidate-rollback", { failed: failedReleaseId, fallback: fallback.releaseId });
      if (!runtime.harnessInstalled) {
        setDesktopDshEngineState(buildNotInstalledDshEngineState(runtime));
      }
    }
  }
  throw new Error("Standalone core fallback could not be started");
}

function canRefreshRuntimeInPlace(): boolean {
  return app.isPackaged
    && !masChannel
    && uprightShellMode
    && runtimeManager !== null
    && standaloneCoreSupervisor?.info?.supportsInPlaceRefresh === true
    && !runtimeResetInProgress
    && !appExitRequested;
}

function applyStagedRuntimeInPlace(): Promise<RuntimeUpdateInPlaceRefreshResult> {
  if (runtimeRefreshInFlight !== null) return runtimeRefreshInFlight;
  const abort = new AbortController();
  runtimeRefreshAbort = abort;
  const task = new Promise<RuntimeUpdateInPlaceRefreshResult>(resolve => {
    enqueueAction(async () => {
      try {
        resolve(await performApplyStagedRuntimeInPlace(abort.signal));
      } catch (error) {
        logDiagnostic("runtime-inplace-refresh-failed", {
          error: error instanceof Error ? error.stack ?? error.message : String(error)
        });
        resolve({
          ok: false,
          outcome: "blocked",
          blockedReason: "刷新未完成，已保持当前版本，可稍后重试。"
        });
      }
    });
  }).finally(() => {
    if (runtimeRefreshInFlight === task) runtimeRefreshInFlight = null;
    if (runtimeRefreshAbort === abort) runtimeRefreshAbort = null;
  });
  runtimeRefreshInFlight = task;
  return task;
}

async function stopDshEngineStrictForRefresh(userDataPath: string): Promise<void> {
  pendingWorkspaceSelectionAfterDshReady = false;
  dshEngineGeneration += 1;
  dshWarmupScheduler.cancel();
  const pendingStart = dshEngineStartPromise;
  if (controller !== null) {
    await controller.stop("restart");
    controller = null;
  }
  if (pendingStart !== null) {
    await pendingStart;
  }
  const lateController = controller as DesktopController | null;
  if (lateController !== null) {
    await lateController.stop("restart");
    if (controller === lateController) controller = null;
  }
  await assertPreviousHarnessExited(path.join(userDataPath, "runtime-process.json"));
  dshBackgroundAuthSession = null;
  dshEngineStartPromise = null;
  dshProfileRecoveredScope = null;
  lastHarnessReadyState = null;
}

async function stopStandaloneCoreStrictForRefresh(options: { onlyIfIdle: boolean }): Promise<void> {
  const supervisor = standaloneCoreSupervisor;
  if (supervisor !== null) {
    await supervisor.stop(options);
  }
  if (standaloneCoreSupervisor === supervisor) {
    standaloneCoreSupervisor = null;
    standaloneCorePluginPath = null;
  }
  clearStandaloneCoreDshTargetState();
  invalidateStandaloneShellReadiness();
  standaloneAuthAbort?.abort();
  standaloneAuthAbort = null;
}

async function performApplyStagedRuntimeInPlace(signal: AbortSignal): Promise<RuntimeUpdateInPlaceRefreshResult> {
  const manager = runtimeManager;
  if (manager === null) {
    return { ok: false, outcome: "blocked", fallbackToRestart: true };
  }
  const userDataPath = app.getPath("userData");
  let warmupWasScheduledBeforeRefresh = false;
  return await executeInPlaceRuntimeRefresh<LaunchRuntime, ResolvedElectronRuntime>({
    signal,
    getCancellation: () => {
      if (appExitRequested) {
        return { cancelled: true, destructiveExitOrInstall: true, reason: "应用正在退出，已取消刷新" };
      }
      if (runtimeResetInProgress) {
        return { cancelled: true, destructiveExitOrInstall: true, reason: "正在重置运行环境，已取消刷新" };
      }
      if (appUpdateNotices.isInstalling()) {
        return { cancelled: true, destructiveExitOrInstall: true, reason: "正在安装客户端更新，请稍候" };
      }
      if (signal.aborted) {
        return { cancelled: true, destructiveExitOrInstall: true, reason: "刷新已取消，请稍后重试" };
      }
      return { cancelled: false };
    },
    canRefreshInPlace: () => canRefreshRuntimeInPlace(),
    isAppUpdateInstalling: () => appUpdateNotices.isInstalling(),
    isAppUpdateSuppressed: () => runtimeUpdateNotices.isSuppressedByAppUpdate(),
    isAccountScopeTransitionActive: () => accountScopeOperationsInFlight > 0 || accountScopeTransitions.active || accountScopeRelaunchScheduled,
    isDshHarnessInstallInFlight: () => dshHarnessInstallPromise !== null,
    isDshEngineStarting: () => dshEngineStartPromise !== null || desktopDshEngineState.status === "starting",
    hasOpenLongArticleWindows: () => longArticleWindows.size > 0,
    hasOpenConversationWindows: () => conversationWindows.size > 0,
    hasOpenMiniAppWindows: () => miniAppWindows.size > 0 || docsMiniAppWindow.isOpen(),
    isCallWindowVisible: () => callWindow.isVisible(),
    getPageState: () => rendererRuntimePageState,
    acquireRendererRefreshGuard: () => requestRendererRefreshGuard("acquire"),
    isRendererRefreshGuardValid: leaseToken => isRendererRefreshGuardLeaseValid(leaseToken),
    releaseRendererRefreshGuard: leaseToken => { void requestRendererRefreshGuard("release", 500, leaseToken).catch(() => undefined); },
    getCoreBusyStatus: async () => (
      standaloneCoreSupervisor === null
        ? { status: "error", reason: "Standalone core is unavailable" }
        : await standaloneCoreSupervisor.getBusyStatus()
    ),
    waitForManagerIdle: () => manager.waitForIdle(),
    stagedCandidateReleaseId: () => manager.stagedCandidateReleaseId(),
    activeCandidateReleaseId: () => manager.activeCandidateReleaseId(),
    resolveActiveFallbackRelease: () => manager.resolveActiveRelease(),
    currentActiveReleaseId: () => activeLaunchRuntime?.release?.releaseId,
    prepareConversationWindowsToClose: () => conversationWindows.prepareToClose(),
    captureSnapshot: () => ({
      previousRuntime: activeLaunchRuntime,
      previousReleaseId: activeLaunchRuntime?.release?.releaseId,
      previousPort: standaloneCoreSupervisor?.info?.port,
      previousOrigin: activeHarnessOrigin,
      savedRouteUrl: mainWindow !== null && !mainWindow.isDestroyed() ? mainWindow.webContents.getURL() : ""
    }),
    beginStopPhase: () => {
      clearRuntimeTransientRetryTimer();
      warmupWasScheduledBeforeRefresh = dshWarmupScheduler.isScheduled() || desktopDshEngineState.warmupScheduled === true;
      runtimeRefreshActive = true;
      runtimeRefreshOwnNavigation = false;
      unexpectedNavigationDuringRefresh = false;
      deferredCoreCrashDuringRefresh = null;
      deferredMainRendererCrashDuringRefresh = null;
      pendingWorkspaceSelectionAfterDshReady = false;
      dshEngineGeneration += 1;
      dshWarmupScheduler.cancel();
      if (warmupWasScheduledBeforeRefresh && desktopDshEngineState.status === "idle") {
        setDesktopDshEngineState({
          ...desktopDshEngineState,
          warmupScheduled: false
        });
      }
      if (standaloneCoreRecoveryTimer !== null) {
        clearTimeout(standaloneCoreRecoveryTimer);
        standaloneCoreRecoveryTimer = null;
      }
      standaloneCoreRecoveryState = "idle";
      standaloneCoreRecoveryGeneration += 1;
      standaloneCoreCrashRecovery.reset();
      if (mainRendererRecoveryTimer !== null) {
        clearTimeout(mainRendererRecoveryTimer);
        mainRendererRecoveryTimer = null;
        mainRendererRecoveryTimerGeneration = null;
      }
    },
    endRefreshPhase: () => {
      runtimeRefreshActive = false;
      runtimeRefreshOwnNavigation = false;
      unexpectedNavigationDuringRefresh = false;
      const deferredCrash = deferredCoreCrashDuringRefresh;
      deferredCoreCrashDuringRefresh = null;
      const deferredRendererCrash = deferredMainRendererCrashDuringRefresh;
      deferredMainRendererCrashDuringRefresh = null;
      if (
        deferredCrash !== null
        && !appExitRequested
        && uprightShellMode
        && standaloneCoreSupervisor === null
      ) {
        warmupWasScheduledBeforeRefresh = false;
        scheduleStandaloneCoreCrashRecovery(deferredCrash);
        return;
      }
      const restoreWarmup = warmupWasScheduledBeforeRefresh;
      warmupWasScheduledBeforeRefresh = false;
      if (
        restoreWarmup
        && !appExitRequested
        && !runtimeResetInProgress
        && !appUpdateNotices.isInstalling()
        && uprightShellMode
        && standaloneCoreSupervisor !== null
        && standaloneCoreSupervisor.info !== null
        && activeLaunchRuntime?.harnessInstalled === true
        && !dshLazyMode
        && desktopDshEngineState.status === "idle"
        && !dshWarmupScheduler.isScheduled()
      ) {
        scheduleDeferredDshWarmup();
      }
      if (
        deferredRendererCrash !== null
        && !appExitRequested
        && !runtimeResetInProgress
        && !appUpdateNotices.isInstalling()
        && mainRendererGone
        && mainRendererGoneGeneration === deferredRendererCrash.goneGeneration
        && mainWindow !== null
        && !mainWindow.isDestroyed()
      ) {
        scheduleMainRendererRecovery(deferredRendererCrash.details);
      }
    },
    stopDshEngineStrict: () => stopDshEngineStrictForRefresh(userDataPath),
    restoreDshIdleAfterAbortedStop: () => {
      runtimeRefreshActive = false;
      if (standaloneCoreSupervisor !== null && activeLaunchRuntime?.harnessInstalled === true) {
        setDesktopDshEngineState({
          upright: true,
          status: "idle",
          installed: true,
          lazy: dshLazyMode,
          warmupScheduled: false
        });
        scheduleDeferredDshWarmup();
      }
    },
    stopStandaloneCoreStrict: options => stopStandaloneCoreStrictForRefresh(options),
    recoverBeforePrepare: async () => {
      if (runtimeDataStore !== null) {
        await recoverRuntimeUpgrade(runtimeDataStore, {
          commitProfile: async (dshHome, releaseId) => {
            await recoverRuntimeManagedProfileTransaction(dshHome, runtimeEnvironment, { commitReleaseId: releaseId });
          },
          commitRelease: releaseId => manager.recoverCommittedCandidate(releaseId)
        });
      }
      if (activeAccountScope !== null) {
        const scopePaths = accountScopeLaunchPaths(userDataPath, activeAccountScope);
        await recoverRuntimeManagedProfileTransaction(scopePaths.dshHome, runtimeEnvironment);
      }
    },
    prepareForLaunch: () => manager.prepareForLaunch(),
    hasStandaloneCoreBundle: release => hasStandaloneCoreBundle(release.standalonePluginPath),
    quarantineCandidate: (releaseId, failure) => manager.quarantineCandidate(failure, releaseId),
    rollbackCandidate: (releaseId, failure) => manager.rollbackCandidate(failure, releaseId),
    configureAndLaunch: async (release, snapshot) => {
      throwIfRefreshCancelled(signal);
      const launchOptions: UprightStandaloneLaunchOptions = {
        ...(snapshot.previousPort === undefined ? {} : { preferredPort: snapshot.previousPort }),
        initialRouteUrl: snapshot.savedRouteUrl,
        previousOrigin: snapshot.previousOrigin,
        abortOnUnexpectedNavigation: true,
        signal
      };
      throwIfUnexpectedRefreshNavigation(launchOptions);
      let runtime = launchRuntimeFromRelease(release);
      await configureAccountScopeForRuntime(userDataPath, runtime, signal);
      throwIfRefreshCancelled(signal);
      throwIfUnexpectedRefreshNavigation(launchOptions);
      const accountScope = activeAccountScope;
      if (accountScope === null) throw new Error("DSH account scope is unavailable");
      const paths = accountScopeLaunchPaths(userDataPath, accountScope);
      uprightShellMode = true;
      activeLaunchRuntime = runtime;
      runtimeRecoveryRequired = false;

      if (!runtime.harnessInstalled) {
        setDesktopDshEngineState(buildNotInstalledDshEngineState(runtime));
        runtime = await launchUprightPluginOnlyRuntime(runtime, paths, false, launchOptions);
        activeLaunchRuntime = runtime;
        if (!runtime.harnessInstalled) {
          return {
            runtime,
            releaseId: runtime.release?.releaseId,
            harnessInstalled: false,
            port: standaloneCoreSupervisor?.info?.port
          };
        }
      }

      setDesktopDshEngineState({
        upright: true,
        status: "idle",
        installed: true,
        lazy: dshLazyMode,
        warmupScheduled: !dshLazyMode
      });
      runtime = await launchUprightStandaloneCoreWithLazyProbation(runtime, paths, false, {
        ...launchOptions,
        validateProbationAlways: true
      });
      activeLaunchRuntime = runtime;
      throwIfRefreshCancelled(signal);
      if (standaloneCoreSupervisor !== null && standaloneCoreSupervisor.info !== null) {
        runtimeRefreshActive = false;
        scheduleDeferredDshWarmup();
      }
      return {
        runtime,
        releaseId: runtime.release?.releaseId,
        harnessInstalled: true,
        port: standaloneCoreSupervisor?.info?.port
      };
    },
    isCoreRunning: () => standaloneCoreSupervisor !== null && standaloneCoreSupervisor.info !== null,
    hasUnexitedCoreProcess: () => standaloneCoreSupervisor?.hasUnexitedChild === true,
    restoreFallbackRuntime: async (snapshot, fallbackRelease) => {
      throwIfRefreshCancelled(signal);
      if (standaloneCoreSupervisor?.hasUnexitedChild === true) {
        throw new Error("Previous standalone core process has not exited; refusing concurrent fallback launch");
      }
      let resolvedFallback = fallbackRelease;
      if (
        resolvedFallback === undefined
        && (snapshot.previousRuntime === null || !existsSync(snapshot.previousRuntime.standalonePluginPath))
      ) {
        resolvedFallback = await manager.resolveActiveRelease();
        throwIfRefreshCancelled(signal);
      }
      const targetRuntime = resolvedFallback !== undefined
        ? launchRuntimeFromRelease(resolvedFallback)
        : snapshot.previousRuntime;
      if (targetRuntime === null) {
        throw new Error("Fallback runtime is unavailable");
      }
      if (resolvedFallback !== undefined || activeAccountScope === null) {
        await configureAccountScopeForRuntime(userDataPath, targetRuntime, signal);
        throwIfRefreshCancelled(signal);
      }
      if (activeAccountScope === null) {
        throw new Error("DSH account scope is unavailable for fallback recovery");
      }
      const launchOptions: UprightStandaloneLaunchOptions = {
        ...(snapshot.previousPort === undefined ? {} : { preferredPort: snapshot.previousPort }),
        initialRouteUrl: snapshot.savedRouteUrl,
        previousOrigin: snapshot.previousOrigin,
        signal
      };
      activeLaunchRuntime = targetRuntime;
      const recoveryPaths = accountScopeLaunchPaths(userDataPath, activeAccountScope);
      await startUprightStandaloneCore(targetRuntime, recoveryPaths, launchOptions);
      throwIfRefreshCancelled(signal);
      if (targetRuntime.harnessInstalled) {
        setDesktopDshEngineState({
          upright: true,
          status: "idle",
          installed: true,
          lazy: dshLazyMode,
          warmupScheduled: !dshLazyMode
        });
        runtimeRefreshActive = false;
        scheduleDeferredDshWarmup();
      } else {
        setDesktopDshEngineState(buildNotInstalledDshEngineState(targetRuntime));
      }
    },
    renderFailure: async error => {
      await renderFailure(error, true);
    },
    logDiagnostic
  });
}

function cancelBackgroundDshHarnessInstall(): void {
  pendingWorkspaceSelectionAfterDshReady = false;
  dshHarnessInstallAbort?.abort();
}

async function installAndStartBackgroundDshEngine(): Promise<void> {
  if (!uprightShellMode || appExitRequested || runtimeRefreshActive) return;
  if (activeLaunchRuntime?.harnessInstalled === true) {
    await ensureBackgroundDshEngineStarted();
    return;
  }
  if (dshHarnessInstallPromise !== null) {
    await dshHarnessInstallPromise;
    return;
  }
  const runtime = activeLaunchRuntime;
  const manager = runtimeManager;
  if (runtime === null || manager === null || runtime.release === undefined) {
    const downloadSizeBytes = harnessDownloadSizeBytes(runtime);
    setDesktopDshEngineState({
      upright: true,
      status: "failed",
      installed: false,
      failureStage: "install",
      lazy: dshLazyMode,
      warmupScheduled: false,
      error: "运行环境管理器尚未就绪，请稍后重试",
      ...(downloadSizeBytes === undefined ? {} : { downloadSizeBytes })
    });
    return;
  }

  const releaseId = runtime.release.releaseId;
  const downloadSizeBytes = harnessDownloadSizeBytes(runtime);
  const generation = dshEngineGeneration;
  const abort = new AbortController();
  dshHarnessInstallAbort = abort;
  let lastProgressEmitMs = 0;
  let lastPhase: "download" | "verify" | "install" = "download";
  let lastPercent = 0;
  let committedRelease: ResolvedElectronRuntime | null = null;

  setDesktopDshEngineState({
    upright: true,
    status: "downloading",
    installed: false,
    installPhase: "download",
    installPercent: 0,
    lazy: dshLazyMode,
    warmupScheduled: false,
    ...(downloadSizeBytes === undefined ? {} : { downloadSizeBytes })
  });
  logDiagnostic("upright-dsh-harness-install-start", { releaseId, downloadSizeBytes });
  logUprightTiming("dsh-harness-install-start", { releaseId });

  let task!: Promise<void>;
  task = (async () => {
    try {
      const updatedRelease = await manager.ensureHarnessInstalled(
        releaseId,
        progress => {
          if (abort.signal.aborted || !isDshGenerationActive(generation)) return;
          const phase = progress.phase;
          const percent = phase === "download"
            ? Math.max(0, Math.min(100, Math.round(progress.harnessPercent)))
            : 100;
          const now = Date.now();
          if (phase === lastPhase && percent === lastPercent) return;
          if (phase === lastPhase && percent < 100 && now - lastProgressEmitMs < 80) return;
          lastProgressEmitMs = now;
          lastPhase = phase;
          lastPercent = percent;
          setDesktopDshEngineState({
            upright: true,
            status: phase === "download" ? "downloading" : "installing",
            installed: false,
            installPhase: phase,
            installPercent: percent,
            lazy: dshLazyMode,
            warmupScheduled: false,
            ...(downloadSizeBytes === undefined ? {} : { downloadSizeBytes })
          });
        },
        abort.signal
      );
      // Commit point succeeded on disk: always reconcile activeLaunchRuntime
      // even if a cancel arrived concurrently during the final atomic rename.
      committedRelease = updatedRelease;
      if (activeLaunchRuntime?.release?.releaseId === updatedRelease.releaseId) {
        activeLaunchRuntime = launchRuntimeFromRelease(updatedRelease);
      }
      logDiagnostic("upright-dsh-harness-installed", {
        releaseId: updatedRelease.releaseId,
        cancelledAfterCommit: abort.signal.aborted
      });
      logUprightTiming("dsh-harness-installed", { releaseId: updatedRelease.releaseId });
      if (abort.signal.aborted || !isDshGenerationActive(generation) || appExitRequested) {
        if (!appExitRequested && uprightShellMode && isDshGenerationActive(generation)) {
          const quarantined = desktopDshEngineState.quarantinedPackages;
          setDesktopDshEngineState({
            upright: true,
            status: "idle",
            installed: true,
            lazy: dshLazyMode,
            warmupScheduled: false,
            ...(quarantined === undefined ? {} : { quarantinedPackages: quarantined })
          });
        }
      }
    } catch (error) {
      if (abort.signal.aborted || !isDshGenerationActive(generation)) {
        logDiagnostic("upright-dsh-harness-install-cancelled", { releaseId });
        if (!appExitRequested && uprightShellMode && isDshGenerationActive(generation)) {
          if (activeLaunchRuntime?.harnessInstalled === true) {
            const quarantined = desktopDshEngineState.quarantinedPackages;
            setDesktopDshEngineState({
              upright: true,
              status: "idle",
              installed: true,
              lazy: dshLazyMode,
              warmupScheduled: false,
              ...(quarantined === undefined ? {} : { quarantinedPackages: quarantined })
            });
          } else {
            setDesktopDshEngineState(buildNotInstalledDshEngineState(activeLaunchRuntime));
          }
        }
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      logDiagnostic("upright-dsh-harness-install-failed", error);
      logUprightTiming("dsh-harness-install-failed", { message: message.slice(0, 240) });
      setDesktopDshEngineState({
        upright: true,
        status: "failed",
        installed: false,
        failureStage: "install",
        lazy: dshLazyMode,
        warmupScheduled: false,
        error: message,
        ...(downloadSizeBytes === undefined ? {} : { downloadSizeBytes })
      });
    } finally {
      if (dshHarnessInstallAbort === abort) {
        dshHarnessInstallAbort = null;
      }
      if (dshHarnessInstallPromise === task) {
        dshHarnessInstallPromise = null;
      }
    }
  })();

  dshHarnessInstallPromise = task;
  await task;

  // Keep install and startup promises strictly decoupled so quit/switch/restart
  // can immediately abort Harness startup without blocking on dshHarnessInstallPromise.
  if (committedRelease !== null && !abort.signal.aborted && !appExitRequested && isDshGenerationActive(generation)) {
    await ensureBackgroundDshEngineStarted();
  }
}

async function ensureBackgroundDshEngineStarted(): Promise<void> {
  if (!uprightShellMode || appExitRequested || runtimeRefreshActive) return;
  dshWarmupScheduler.cancel();
  if (desktopDshEngineState.upright && desktopDshEngineState.status === "ready") return;
  if (dshEngineStartPromise !== null) return await dshEngineStartPromise;
  const runtime = activeLaunchRuntime;
  const scope = activeAccountScope;
  if (runtime === null || scope === null || runtime.harnessInstalled === false) return;

  const generation = dshEngineGeneration;
  const preservedQuarantine = desktopDshEngineState.quarantinedPackages;
  setDesktopDshEngineState({
    upright: true,
    status: "starting",
    installed: true,
    lazy: dshLazyMode,
    warmupScheduled: false,
    ...(preservedQuarantine === undefined ? {} : { quarantinedPackages: preservedQuarantine })
  });
  logUprightTiming("dsh-engine-starting");

  let task!: Promise<void>;
  task = (async () => {
    try {
      const userDataPath = app.getPath("userData");
      if (controller !== null) {
        await controller.stop("restart");
        controller = null;
        dshBackgroundAuthSession = null;
      }
      assertDshGenerationActive(generation);
      await ensurePreviousHarnessExitedOnce(userDataPath);
      assertDshGenerationActive(generation);
      await ensureDshProfileRecoveredForScope(scope.dshHome);
      assertDshGenerationActive(generation);
      if (runtime.release?.probation === true && runtimeManager !== null) {
        await runtimeManager.beginCandidateHarnessTrial?.(runtime.release.releaseId);
        assertDshGenerationActive(generation);
      }
      const updated = await launchHarnessRuntime(
        runtime,
        accountScopeLaunchPaths(userDataPath, scope),
        false,
        generation
      );
      assertDshGenerationActive(generation);
      activeLaunchRuntime = updated;
      const updatedStandalonePluginPath = updated.standalonePluginPath ?? updated.arkmePluginPath;
      const coreNeedsSwitch = !hasStandaloneCoreBundle(updatedStandalonePluginPath)
        || standaloneCoreSupervisor === null
        || standaloneCoreSupervisor.info === null
        || standaloneCorePluginPath === null
        || updatedStandalonePluginPath !== standaloneCorePluginPath;
      if (coreNeedsSwitch) {
        if (activeHarnessOrigin !== null) {
          await conversationWindows.prepareToClose();
  arkoQuickWindow.invalidate();
        }
        assertDshGenerationActive(generation);
        if (hasStandaloneCoreBundle(updatedStandalonePluginPath)) {
          await startUprightStandaloneCore(updated, accountScopeLaunchPaths(userDataPath, scope));
        } else {
          const activeController = controller as DesktopController | null;
          if (activeController !== null) {
            await activeController.stop("restart");
            controller = null;
          }
          assertDshGenerationActive(generation);
          dshBackgroundAuthSession = null;
          clearStandaloneCoreDshTargetState();
          invalidateStandaloneShellReadiness();
          standaloneAuthAbort?.abort();
          standaloneAuthAbort = null;
          await standaloneCoreSupervisor?.stop();
          standaloneCoreSupervisor = null;
          standaloneCorePluginPath = null;
          assertDshGenerationActive(generation);
          uprightShellMode = false;
          setDesktopDshEngineState({ upright: false, status: "idle", installed: true, lazy: false, warmupScheduled: false });
          enqueueAction(async () => {
            if (appExitRequested || !isDshGenerationActive(generation)) return;
            await bootstrap(true);
          });
          return;
        }
      }
      assertDshGenerationActive(generation);
      const authSession = dshBackgroundAuthSession;
      if (authSession === null || authSession.signal.aborted) {
        clearStandaloneCoreDshTargetState();
        throw new Error("Background DSH engine session is unavailable");
      }
      const dshOrigin = new URL(authSession.url).origin;
      const bindResult = await updateStandaloneCoreDshTarget(
        standaloneCoreSupervisor,
        dshOrigin,
        harnessCookieHeader(authSession),
        authSession
      );
      assertDshGenerationActive(generation);
      if (!bindResult.applied || !bindResult.ok) {
        throw new Error("Failed to bind background DSH engine target to standalone core");
      }
      const currentQuarantine = desktopDshEngineState.quarantinedPackages;
      logDiagnostic("upright-dsh-engine-ready", { url: authSession.url });
      setDesktopDshEngineState({
        upright: true,
        status: "ready",
        installed: true,
        lazy: dshLazyMode,
        warmupScheduled: false,
        url: authSession.url,
        ...(currentQuarantine === undefined ? {} : { quarantinedPackages: currentQuarantine })
      });
      logUprightTiming("dsh-engine-ready");
      const verifiedShellUrl = await verifyUprightStandaloneShellReady().catch(() => null);
      if (verifiedShellUrl !== null && isDshGenerationActive(generation)) {
        maybeLogUprightRenderReady(verifiedShellUrl);
      }
      if (deferredAccountScopeRelaunch && !holdCandidateNavigation && isDshGenerationActive(generation)) {
        deferredAccountScopeRelaunch = false;
        scheduleAccountScopeRelaunch();
      }
      if (pendingWorkspaceSelectionAfterDshReady && controller !== null && isDshGenerationActive(generation)) {
        pendingWorkspaceSelectionAfterDshReady = false;
        enqueueAction(async () => {
          await controller?.chooseAndSwitchWorkspace();
        });
      }
    } catch (error) {
      if (error instanceof DshEngineLaunchCancelledError) return;
      if (!isDshGenerationActive(generation)) {
        logDiagnostic("upright-dsh-engine-cancel-cleanup-failed", error);
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      logDiagnostic("upright-dsh-engine-failed", error);
      logUprightTiming("dsh-engine-failed", { message: message.slice(0, 240) });
      await updateStandaloneCoreDshTarget(standaloneCoreSupervisor, null);
      if (!isDshGenerationActive(generation)) return;
      setDesktopDshEngineState({
        upright: true,
        status: "failed",
        installed: true,
        failureStage: "start",
        lazy: dshLazyMode,
        warmupScheduled: false,
        error: message,
        ...(preservedQuarantine === undefined ? {} : { quarantinedPackages: preservedQuarantine })
      });
    } finally {
      if (dshEngineStartPromise === task) {
        dshEngineStartPromise = null;
      }
    }
  })();

  dshEngineStartPromise = task;
  await task;
}

async function cancelAndStopBackgroundDshEngine(stopReason: "restart" | "failure"): Promise<void> {
  pendingWorkspaceSelectionAfterDshReady = false;
  dshEngineGeneration += 1;
  dshWarmupScheduler.cancel();
  dshHarnessInstallAbort?.abort();
  dshHarnessInstallAbort = null;
  const pendingInstall = dshHarnessInstallPromise;
  const pendingStart = dshEngineStartPromise;
  if (controller !== null) {
    await controller.stop(stopReason).catch(() => undefined);
  }
  if (pendingInstall !== null) {
    await pendingInstall.catch(() => undefined);
  }
  if (pendingStart !== null) {
    await pendingStart;
  }
  if (controller !== null) {
    await controller.stop(stopReason);
    controller = null;
  }
  dshBackgroundAuthSession = null;
  dshEngineStartPromise = null;
  await updateStandaloneCoreDshTarget(standaloneCoreSupervisor, null);
}

async function restartBackgroundDshEngine(): Promise<void> {
  if (runtimeRefreshActive) return;
  if (!uprightShellMode) {
    await controller?.retry();
    return;
  }
  if (activeLaunchRuntime?.harnessInstalled === false) {
    // Never bypass the explicit download confirmation card from restart/menu actions.
    navigateRendererToDshEngine();
    return;
  }
  await cancelAndStopBackgroundDshEngine("restart");
  setDesktopDshEngineState({
    upright: true,
    status: "idle",
    installed: true,
    lazy: dshLazyMode,
    warmupScheduled: false,
    ...(desktopDshEngineState.quarantinedPackages === undefined
      ? {}
      : { quarantinedPackages: desktopDshEngineState.quarantinedPackages })
  });
  await ensureBackgroundDshEngineStarted();
}

async function repairBackgroundDshEngineSafeMode(): Promise<void> {
  if (!uprightShellMode || runtimeRefreshActive || activeAccountScope === null || activeLaunchRuntime?.harnessInstalled === false) return;
  await cancelAndStopBackgroundDshEngine("failure");

  let quarantinedPackages: string[] | undefined;
  try {
    const failureText = desktopDshEngineState.error?.trim()
      || "ERR_MODULE_NOT_FOUND cordis plugin failed";
    const transaction = await prepareOptionalExtensionRecovery({
      dshHome: activeAccountScope.dshHome,
      environment: runtimeEnvironment,
      failureText,
      ...(activeLaunchRuntime?.release === undefined
        ? {}
        : { runtimeReleaseId: activeLaunchRuntime.release.releaseId })
    });
    if (transaction !== undefined) {
      await activateOptionalExtensionRecovery(transaction);
      quarantinedPackages = transaction.receipt.entries.map(entry => entry.packageName);
      logDiagnostic("upright-dsh-safe-mode-quarantined", { quarantinedPackages });
    }
  } catch (error) {
    logDiagnostic("upright-dsh-safe-mode-prepare-failed", error);
  }

  setDesktopDshEngineState({
    upright: true,
    status: "idle",
    installed: true,
    lazy: dshLazyMode,
    warmupScheduled: false,
    ...(quarantinedPackages === undefined ? {} : { quarantinedPackages })
  });
  await ensureBackgroundDshEngineStarted();
}

async function configureAccountScopeForRuntime(
  userDataPath: string,
  runtime: LaunchRuntime,
  signal?: AbortSignal
): Promise<void> {
  throwIfRefreshCancelled(signal);
  desktopSessionSelection.invalidate();
  const store = new DshAccountScopeStore(userDataPath, undefined, async (source, target) => {
    await ensurePreviousHarnessExitedOnce(userDataPath);
    await runtimeDataStore?.transferCommittedIdentity(source, target);
  });
  const supportsAccountScope = await arkmePluginSupportsDesktopAccountScope(
    runtime.standalonePluginPath ?? runtime.arkmePluginPath
  );
  throwIfRefreshCancelled(signal);
  if (supportsAccountScope) {
    const deferLegacyMigration = runtime.runtimeManaged || masChannel;
    const launchedScope = await store.launch({ deferLegacyMigration });
    throwIfRefreshCancelled(signal);
    accountScopeStore = store;
    activeAccountScope = launchedScope;
    accountScopeReady = false;
    return;
  }
  const configured = await store.configured();
  throwIfRefreshCancelled(signal);
  if (configured) {
    throw new Error("当前 Arkme 运行环境不支持已启用的 DSH 账号会话隔离");
  }
  const legacyScope = await store.legacyLaunch();
  throwIfRefreshCancelled(signal);
  accountScopeStore = null;
  accountScopeChoices = [];
  activeAccountScope = legacyScope;
  accountScopeReady = true;
}

async function attestDesktopAccountScope(
  identity: DesktopAccountScopeIdentity
): Promise<{ status: "ready" | "relaunch" }> {
  if (runtimeRefreshActive) throw new Error("正在刷新运行环境，请稍后再切换账号");
  if (accountScopeTransitions.active) throw new Error("DSH account scope transition is already active");
  const store = accountScopeStore;
  if (store === null) throw new Error("DSH account scope store is unavailable");
  accountScopeOperationsInFlight += 1;
  try {
    await conversationWindows.prepareToClose();
    arkoQuickWindow.invalidate();
    if (runtimeRefreshActive) throw new Error("正在刷新运行环境，请稍后再切换账号");
    // Reconciliation only plans legacy moves. The stopped-process relaunch owns
    // the actual rename, including recovery after commit but before migration.
    const result = await store.reconcile(identity, {deferLegacyMigration: true, relaunchOnAccountClaim: process.env.ARKME_LOCAL_SESSION_TAKEOVER === "1"});
    if (runtimeRefreshActive) throw new Error("正在刷新运行环境，请稍后再切换账号");
    if (result.status !== "ready") {
      if (typeof miniAppWindows !== "undefined") {
        miniAppWindows.setAccount(null);
        miniAppWindows.closeAll();
      }
      if (typeof docsMiniAppWindow !== "undefined") {
        docsMiniAppWindow.setAccount(null);
        docsMiniAppWindow.closeAll();
      }
      await renderAccountScopeWaiting();
    }
    if (runtimeRefreshActive) throw new Error("正在刷新运行环境，请稍后再切换账号");
    activeAccountScope = result.launch;
    accountScopeReady = result.status === "ready";
    if (accountScopeReady) {
      await refreshAccountScopeMenu();
      await revealAttestedHarness();
    }
    else {
      scheduleAccountScopeRelaunch();
    }
    return { status: result.status };
  } finally {
    accountScopeOperationsInFlight = Math.max(0, accountScopeOperationsInFlight - 1);
  }
}

async function prepareDesktopAccountScope(
  identity: DesktopAccountScopeIdentity,
  signal?: AbortSignal
): Promise<{ transitionRef: string }> {
  if (runtimeRefreshActive) throw new Error("正在刷新运行环境，请稍后再切换账号");
  accountScopeOperationsInFlight += 1;
  try {
    const previousReady = accountScopeReady;
    return await accountScopeTransitions.prepare(identity, {
      enter: async () => {
        if (runtimeRefreshActive) throw new Error("正在刷新运行环境，请稍后再切换账号");
        if (typeof miniAppWindows !== "undefined") {
          miniAppWindows.setAccount(null);
          miniAppWindows.closeAll();
        }
        if (typeof docsMiniAppWindow !== "undefined") {
          docsMiniAppWindow.setAccount(null);
          docsMiniAppWindow.closeAll();
        }
        await renderAccountScopeWaiting();
        accountScopeReady = false;
        arkoQuickWindow.invalidate();
      },
      restore: async () => {
        accountScopeReady = previousReady;
        try { await revealAttestedHarness(); }
        catch (error) { accountScopeReady = false; throw error; }
      }
    }, signal);
  } finally {
    accountScopeOperationsInFlight = Math.max(0, accountScopeOperationsInFlight - 1);
  }
}

async function commitDesktopAccountScope(
  transitionRef: string
): Promise<{ status: "ready" | "relaunch" }> {
  if (runtimeRefreshActive) throw new Error("正在刷新运行环境，请稍后再切换账号");
  accountScopeOperationsInFlight += 1;
  try {
    const transition = accountScopeTransitions.prepared(transitionRef);
    const store = accountScopeStore;
    if (store === null) {
      throw new Error("DSH account scope transition is stale");
    }
    const result = await store.reconcile(transition.identity, {deferLegacyMigration: true, relaunchOnAccountClaim: process.env.ARKME_LOCAL_SESSION_TAKEOVER === "1"});
    if (runtimeRefreshActive) throw new Error("正在刷新运行环境，请稍后再切换账号");
    accountScopeTransitions.complete(transitionRef);
    if (transition.identity.kind === "guest" || result.status !== "ready") {
      if (typeof miniAppWindows !== "undefined") {
        miniAppWindows.setAccount(null);
        miniAppWindows.closeAll();
      }
      if (typeof docsMiniAppWindow !== "undefined") {
        docsMiniAppWindow.setAccount(null);
        docsMiniAppWindow.closeAll();
      }
    }
    if (transition.identity.kind === "guest" && desktopDeviceLock?.snapshot().sessionEnded) await desktopDeviceLock.completeLocalLogout();
    activeAccountScope = result.launch;
    accountScopeReady = result.status === "ready";
    if (accountScopeReady) {
      await refreshAccountScopeMenu();
      await revealAttestedHarness();
    }
    else scheduleAccountScopeRelaunch();
    return { status: result.status };
  } finally {
    accountScopeOperationsInFlight = Math.max(0, accountScopeOperationsInFlight - 1);
  }
}

async function abortDesktopAccountScope(transitionRef: string): Promise<{ status: "ready" }> {
  accountScopeOperationsInFlight += 1;
  try {
    accountScopeTransitions.complete(transitionRef);
    accountScopeReady = true;
    await revealAttestedHarness();
    return { status: "ready" };
  } finally {
    accountScopeOperationsInFlight = Math.max(0, accountScopeOperationsInFlight - 1);
  }
}

async function revealAttestedHarness(): Promise<void> {
  if (uprightShellMode) return;
  const state = lastHarnessReadyState;
  if (state !== null) await revealAfterAccountAcknowledgement(
    () => renderState(state), error => logDiagnostic("account-scope-render-failed", error));
}

async function renderAccountScopeWaiting(): Promise<void> {
  if (typeof miniAppWindows !== "undefined") {
    miniAppWindows.setAccount(null);
    miniAppWindows.closeAll();
  }
  if (typeof docsMiniAppWindow !== "undefined") {
    docsMiniAppWindow.setAccount(null);
    docsMiniAppWindow.closeAll();
  }
  if (uprightShellMode) return;
  if (activeHarnessOrigin !== null) await conversationWindows.prepareToClose();
  desktopSessionSelection.invalidate();
  const window = mainWindow;
  if (window === null || window.isDestroyed()) return;
  activeHarnessOrigin = null;
  desktopNotifications.markHarnessLoading();
  const workspacePath = lastHarnessReadyState?.workspacePath ?? controller?.getCurrentWorkspace() ?? "";
  await window.loadURL(createStatusPageUrl(
    statusHtmlPath,
    { kind: "starting", workspacePath },
    runtimeEnvironment
  ));
  if (!window.isVisible()) window.show();
}

function scheduleAccountScopeRelaunch(): void {
  // Attestation may register an account during the trial, but moving its data
  // directory must wait until the verified runtime and snapshot commit together.
  if (holdCandidateNavigation || activeLaunchRuntime === null) {
    deferredAccountScopeRelaunch = true;
    return;
  }
  if (accountScopeRelaunchScheduled) return;
  accountScopeRelaunchScheduled = true;
  setTimeout(() => {
    enqueueAction(async () => {
      try { await switchAccountScopeRuntime(); }
      finally { accountScopeRelaunchScheduled = false; }
    });
  }, 50);
}

async function switchAccountScopeRuntime(): Promise<void> {
  // The editor was drained before the account waiting page replaced it.
  if (standaloneCoreRecoveryTimer !== null) {
    clearTimeout(standaloneCoreRecoveryTimer);
    standaloneCoreRecoveryTimer = null;
  }
  standaloneCoreCrashRecovery.reset();
  dshProfileRecoveredScope = null;
  await conversationWindows.flush();
  if (typeof miniAppWindows !== "undefined") {
    miniAppWindows.setAccount(null);
    miniAppWindows.closeAll();
  }
  if (typeof docsMiniAppWindow !== "undefined") {
    docsMiniAppWindow.setAccount(null);
    docsMiniAppWindow.closeAll();
  }
  desktopSessionSelection.invalidate();
  const store = accountScopeStore;
  if (store === null || activeLaunchRuntime === null) throw new Error("DSH account scope runtime is unavailable");
  await cancelAndStopBackgroundDshEngine("restart");
  // Re-read activeLaunchRuntime after pending install/start tasks settle so an
  // install that committed right before account switch is reflected immediately.
  const runtime = activeLaunchRuntime;
  if (runtime === null) throw new Error("DSH account scope runtime is unavailable");
  activeHarnessOrigin = null;
  accountScopeReady = false;
  lastHarnessReadyState = null;
  const scope = await store.launch();
  activeAccountScope = scope;
  logPath = scope.logPath;
  const launchPaths = accountScopeLaunchPaths(app.getPath("userData"), scope);
  if (uprightShellMode) {
    if (runtime.harnessInstalled === false) {
      setDesktopDshEngineState(buildNotInstalledDshEngineState(runtime));
      await startUprightStandaloneCore(runtime, launchPaths);
      return;
    }
    setDesktopDshEngineState({
      upright: true,
      status: "idle",
      installed: true,
      lazy: dshLazyMode,
      warmupScheduled: !dshLazyMode
    });
    await startUprightStandaloneCore(runtime, launchPaths);
    scheduleDeferredDshWarmup();
    return;
  }
  await ensureDshProfileRecoveredForScope(scope.dshHome);
  activeLaunchRuntime = await launchHarnessRuntime(runtime, launchPaths);
}

function accountScopeLaunchPaths(
  userDataPath: string,
  scope: DshAccountScopeLaunch
): HarnessLaunchPaths {
  return {
    userDataPath,
    settingsPath: scope.settingsPath,
    dshHome: scope.dshHome,
    harnessLogPath: scope.logPath,
    runtimeScopeRef: scope.runtimeScopeRef,
    accountScopeRequired: accountScopeStore !== null,
    ...(process.env.ARKME_LOCAL_SESSION_TAKEOVER === "1" && scope.owner.kind === "account" ? {
      localSessionStore: { root: path.join(homedir(), ".arkme", "sessions", runtimeEnvironment, scope.owner.accountRef), accountRef: scope.owner.accountRef }
    } : {})
  };
}

function desktopNotificationCapability(): boolean {
  return desktopNativeNotificationAvailable(
    process.platform,
    Notification.isSupported(),
    desktopNotificationPermission,
    app.isPackaged
  );
}

function desktopNotificationReportedPermission(): DesktopNotificationPermissionState {
  return process.platform === "darwin" && !app.isPackaged
    ? "unavailable"
    : desktopNotificationPermission;
}

function rendererReportedPermission(
  permission: DesktopNotificationPermissionState
): DesktopNotificationPermissionState {
  return rendererReportedDesktopNotificationPermission(
    process.platform,
    desktopNotificationPermission,
    permission
  );
}

function setDesktopNotificationPermission(
  permission: DesktopNotificationPermissionState,
  source: string
): void {
  if (!Notification.isSupported()) permission = "unavailable";
  if (permission === desktopNotificationPermission) return;
  desktopNotificationPermission = permission;
  logDiagnostic("desktop-notification-permission", { permission, source });
  safeSendToWindow(mainWindow, DESKTOP_NOTIFICATION_PERMISSION_CHANGED_CHANNEL, permission);
}

async function refreshDesktopNotificationPermission(
  source: string
): Promise<DesktopNotificationPermissionState> {
  if (process.platform !== "darwin") return desktopNotificationPermission;
  const permission = await macNotificationPermissionReader.refresh();
  setDesktopNotificationPermission(permission, source);
  return permission;
}

function isCurrentHarnessSender(webContentsId: number, senderUrl: string): boolean {
  if (activeHarnessOrigin === null || mainWindow === null || mainWindow.isDestroyed()
    || mainWindow.webContents.id !== webContentsId) return false;
  try { return new URL(senderUrl).origin === activeHarnessOrigin; }
  catch { return false; }
}

function currentHarnessMainFrameUrl(event: Electron.IpcMainEvent): string | undefined {
  const senderFrame = event.senderFrame;
  if (senderFrame === null || senderFrame !== event.sender.mainFrame) return undefined;
  return isCurrentHarnessSender(event.sender.id, senderFrame.url) ? senderFrame.url : undefined;
}

ipcMain.on("arkme-desktop:window-drag", (event, message: unknown) => {
  if (currentHarnessMainFrameUrl(event) !== undefined) macPointerWindowDrag?.accept(message);
});

async function launchHarnessRuntime(
  initialRuntime: LaunchRuntime,
  paths: HarnessLaunchPaths,
  reloadingBadRelease = false,
  expectedGeneration?: number
): Promise<LaunchRuntime> {
  if (!uprightShellMode) {
    setActiveRuntimeOwnsDesktopTheme(false);
  }
  let runtime = initialRuntime;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assertDshGenerationActive(expectedGeneration);
    const initialAccountScope = activeAccountScope;
    let profileTransaction: RuntimeManagedProfileTransaction | undefined;
    let dataTransaction: RuntimeDataTransaction | undefined;
    let localController: DesktopController | undefined;
    let candidateCompleted = false;
    holdCandidateNavigation = runtime.release?.probation === true
      || (runtime.runtimeManaged && paths.accountScopeRequired && paths.runtimeScopeRef === "web:legacy");
    bufferedHarnessReadyState = null;
    deferredAccountScopeRelaunch = false;
    try {
      if (runtime.release !== undefined) {
        if (runtimeDataStore === null) throw new Error("Runtime data transaction store unavailable");
        dataTransaction = await beginRuntimeUpgrade(runtimeDataStore, {
          dshHome: paths.dshHome,
          releaseId: runtime.release.releaseId,
          harnessIdentity: runtime.release.manifest.artifacts.harness.sha256,
          registry: [path.join(paths.userDataPath, "dsh-account-scopes.json"), paths.settingsPath]
        });
        holdCandidateNavigation ||= dataTransaction !== undefined;
      }
      assertDshGenerationActive(expectedGeneration);
      await initializeHarnessRuntime(
        runtime,
        paths,
        transaction => { profileTransaction = transaction; },
        expectedGeneration,
        created => { localController = created; }
      );
      assertDshGenerationActive(expectedGeneration);
      if (holdCandidateNavigation && runtime.release !== undefined) {
        const authenticated = uprightShellMode ? dshBackgroundAuthSession : harnessAuthSession;
        if (authenticated === null || authenticated.signal.aborted) throw new Error("Harness authentication unavailable");
        await verifyElectronRuntimePluginHealth(
          authenticated.url,
          runtime.release.manifest.artifacts.requiredPlugin.version,
          fetch,
          {headers: {cookie: harnessCookieHeader(authenticated)}, signal: authenticated.signal}
        );
        assertDshGenerationActive(expectedGeneration);
        if (!uprightShellMode) {
          await validateCandidateHarnessPage(runtime, authenticated);
        } else {
          const boundSupervisor = standaloneCoreSupervisor;
          const boundDocGen = standaloneShellDocumentGeneration;
          await verifyUprightStandaloneShellReady();
          assertDshGenerationActive(expectedGeneration);
          const bindResult = await updateStandaloneCoreDshTarget(
            boundSupervisor,
            new URL(authenticated.url).origin,
            harnessCookieHeader(authenticated),
            authenticated
          );
          assertDshGenerationActive(expectedGeneration);
          if (!bindResult.applied || !bindResult.ok) {
            throw new Error("Failed to bind candidate DSH engine target to standalone core");
          }
          if (
            authenticated.signal.aborted
            || standaloneCoreSupervisor !== boundSupervisor
            || standaloneShellDocumentGeneration !== boundDocGen
          ) {
            clearStandaloneCoreDshTargetState();
            throw new Error("Standalone shell or session changed while binding candidate DSH target");
          }
          await verifyUprightStandaloneShellReady();
        }
      }
      assertDshGenerationActive(expectedGeneration);
      if (runtime.release?.probation === true && uprightShellMode) {
        if (
          dshBackgroundAuthSession === null
          || dshBackgroundAuthSession.signal.aborted
          || !standaloneCoreDshTargetBound
          || standaloneCoreSupervisor === null
          || standaloneCoreSupervisor.info === null
          || standaloneShellVerifiedUrl !== standaloneCoreSupervisor.info.url
          || mainWindow === null
          || mainWindow.isDestroyed()
          || mainWindow.webContents.isCrashed()
        ) {
          throw new Error("Standalone shell or DSH session became invalid before commit decision");
        }
      }
      const commitProfile = async () => {
        if (profileTransaction === undefined) return;
        await commitRuntimeManagedProfileTransaction(profileTransaction);
        profileTransaction = undefined;
      };
      const commitRelease = async () => {
        if (runtime.release?.probation !== true) return;
        if (runtimeManager === null) throw new Error("Runtime manager unavailable");
        await runtimeManager.completeCandidate(runtime.release.releaseId);
        candidateCompleted = true;
        logDiagnostic("runtime-candidate-complete", { releaseId: runtime.release.releaseId });
      };
      if (dataTransaction !== undefined) {
        await commitRuntimeUpgrade(dataTransaction, {commitProfile, commitRelease});
      } else {
        await commitProfile();
        await commitRelease();
      }
      if (runtime.release?.probation === true) {
        runtime = launchRuntimeFromRelease({...runtime.release, probation: false});
      }
      await releaseCandidateHarnessNavigation();
      if (!uprightShellMode) runtimeRecoveryRequired = false;
      return runtime;
    } catch (error) {
      if (error instanceof DshEngineLaunchCancelledError || !isDshGenerationActive(expectedGeneration)) {
        await restoreFailedRuntimeTrial(dataTransaction, {
          stopHarness: async () => {
            if (localController === undefined) return;
            await localController.stop("failure");
            if (controller === localController) controller = null;
          },
          rollbackProfile: async () => {
            if (profileTransaction === undefined) return;
            await rollbackRuntimeManagedProfileTransaction(profileTransaction);
            profileTransaction = undefined;
          }
        });
        throw error instanceof DshEngineLaunchCancelledError ? error : new DshEngineLaunchCancelledError();
      }
      holdCandidateNavigation = false;
      bufferedHarnessReadyState = null;
      deferredAccountScopeRelaunch = false;
      if (!uprightShellMode) {
        runtimeRecoveryRequired = true;
        activeHarnessOrigin = null;
      }
      const restored = await restoreFailedRuntimeTrial(dataTransaction, {
        stopHarness: async () => {
          await controller?.stop("failure");
          controller = null;
        },
        rollbackProfile: async () => {
          if (profileTransaction === undefined) return;
          await rollbackRuntimeManagedProfileTransaction(profileTransaction);
          profileTransaction = undefined;
        }
      });
      if (!restored) throw error;
      if (!uprightShellMode) {
        activeAccountScope = initialAccountScope;
        accountScopeTransitions.reset();
        accountScopeReady = accountScopeStore === null;
      }
      if (runtime.release?.probation !== true || runtimeManager === null) throw error;
      if (candidateCompleted) throw error;
      const failedReleaseId = runtime.release.releaseId;
      const reason = error instanceof Error ? error.message : String(error);
      const artifactFailure = isDeterministicRuntimeArtifactError(error);
      const profileFailure = !artifactFailure && !(error instanceof RuntimePluginReadinessError)
        && await isOptionalExtensionProfileFailure(paths.dshHome, error);
      const fallback = artifactFailure
        ? await runtimeManager.quarantineCandidate({
          code: runtimeArtifactFailureCode(error),
          reason
        }, failedReleaseId)
        : await runtimeManager.rollbackCandidate({
          phase: error instanceof RuntimePluginReadinessError ? "plugin-health" : "harness-start",
          scope: error instanceof RuntimePluginReadinessError ? "artifact" : profileFailure ? "profile" : "unknown",
          code: error instanceof RuntimePluginReadinessError ? error.code : profileFailure ? "PROFILE_EXTENSION_START_FAILED" : "RUNTIME_START_FAILED",
          reason
        }, failedReleaseId);
      if (fallback === undefined) {
        if (artifactFailure || reloadingBadRelease) {
          throw new BadRuntimeReleaseBlockedError(
            failedReleaseId,
            runtimeEnvironment,
            reason
          );
        }
        throw error;
      }
      runtime = launchRuntimeFromRelease(fallback);
      logDiagnostic("runtime-candidate-rollback", { failed: failedReleaseId, fallback: fallback.releaseId });
    }
  }
  throw new Error("Electron runtime fallback could not be started");
}

function finishRuntimeBootstrap(harnessLogPath: string): void {
  logPath = harnessLogPath;
  installApplicationMenu();
  void refreshAccountScopeMenu().catch(error => logDiagnostic("account-scope-menu-failed", error));
  checkRuntimeUpdateIfStale("startup");
}

async function resolveLaunchRuntime(userDataPath: string, shellVersionCode: number, manualRetry = false): Promise<LaunchRuntime> {
  if (masChannel) {
    await masBookmarks?.restore();
    const masRuntime = await resolveMasRuntime(process.resourcesPath, process.arch, app.getVersion());
    return {
      ...masRuntime,
      standalonePluginPath: masRuntime.arkmePluginPath,
      harnessInstalled: true
    };
  }
  if (!app.isPackaged) {
    const dshBinPath = resolveDshBinPath(false, process.resourcesPath, import.meta.url);
    const arkmePluginPath = await resolveArkmePluginPathForLaunch(false, process.resourcesPath, import.meta.url);
    const packageManagerBinPath = resolvePnpmBinDirectory(false, process.resourcesPath, import.meta.url);
    return {
      dshBinPath,
      arkmePluginPath,
      standalonePluginPath: arkmePluginPath,
      packageManagerBinPath,
      packageManagerCliPath: path.join(packageManagerBinPath, "..", "pnpm", "bin", "pnpm.cjs"),
      runtimeManaged: false,
      harnessInstalled: true
    };
  }
  const packagedTestPluginPath = await readPackagedTestPluginPath(process.resourcesPath);
  if (packagedTestPluginPath !== undefined) {
    const dshBinPath = resolveDshBinPath(true, process.resourcesPath, import.meta.url);
    const packageManagerBinPath = resolvePnpmBinDirectory(true, process.resourcesPath, import.meta.url);
    return {
      dshBinPath,
      arkmePluginPath: packagedTestPluginPath,
      standalonePluginPath: packagedTestPluginPath,
      packageManagerBinPath,
      packageManagerCliPath: path.join(packageManagerBinPath, "..", "pnpm", "bin", "pnpm.cjs"),
      runtimeManaged: false,
      harnessInstalled: true
    };
  }
  const electronMajor = Number.parseInt(process.versions.electron?.split(".")[0] ?? "", 10);
  const modulesAbi = Number.parseInt(process.versions.modules, 10);
  if (electronMajor !== 43 || modulesAbi !== 148) {
    throw new Error(`Electron runtime requires Electron 43 / ABI 148, received ${process.versions.electron} / ${process.versions.modules}`);
  }
  const root = resolveRuntimeCacheRoot(userDataPath);
  const runtimeServiceBaseUrl = runtimeServiceConfig.serviceBaseUrl;
  const fetcher = ((input: string | URL | Request, init?: RequestInit) => (
    net.fetch(typeof input === "string" ? input : input instanceof URL ? input.href : input, init)
  )) as unknown as typeof fetch;
  runtimeDataStore = new RuntimeDataTransactionStore({userDataPath, environment: runtimeEnvironment});
  const dataStore = runtimeDataStore;
  runtimeManager = new ElectronRuntimeManager({
    root,
    cacheEpoch: RUNTIME_CACHE_EPOCH,
    profileRecoveryKey: () => profileCoreRecoveryKey(userDataPath),
    hasHistoricalHarnessCommitment: () => dataStore.hasCommittedContainers(),
    onRefreshPolicyObserved: () => { runtimeUpdateNotices.recomputeActivationPolicy(); },
    environment: runtimeEnvironment,
    preferPluginOnlyInstall: process.env.ARKME_UPRIGHT_SHELL !== "0",
    manifestContext: {
      os: process.platform === "win32" ? "windows" : process.platform,
      arch: process.arch,
      shellVersion: app.getVersion(),
      electronMajor,
      modulesAbi
    },
    readInitialBaseline: () => readPreviousRuntimeBaseline(userDataPath, runtimeEnvironment, {
      os: process.platform === "win32" ? "windows" : process.platform,
      arch: process.arch,
      shellVersion: app.getVersion(),
      electronMajor,
      modulesAbi
    }),
    fetchManifest: baseline => fetchElectronRuntimeManifest({
      serviceBaseUrl: runtimeServiceBaseUrl,
      platform: process.platform,
      arch: process.arch,
      shellVersion: app.getVersion(),
      electronMajor,
      modulesAbi,
      shellVersionCode,
      ...(baseline === undefined ? {} : { baseline }),
      fetcher
    }),
    installRelease: async (manifest, stagingPath, progress, options) => {
      await installElectronRuntimeRelease(manifest, stagingPath, {
        downloadsPath: path.join(root, "downloads"),
        fetcher,
        ...(progress === undefined ? {} : { onProgress: progress }),
        ...(options?.reuseHarnessFromReleasePath === undefined ? {} : { reuseHarnessFromReleasePath: options.reuseHarnessFromReleasePath })
      });
    },
    installPluginOnly: async (manifest, stagingPath, progress) => {
      await installElectronPluginOnly(manifest, stagingPath, {
        downloadsPath: path.join(root, "downloads"),
        fetcher,
        ...(progress === undefined ? {} : { onProgress: progress })
      });
    },
    installHarnessIntoRelease: async (manifest, releasePath, stagingPath, progress, signal) => {
      await installElectronHarnessIntoRelease(manifest, releasePath, stagingPath, {
        downloadsPath: path.join(root, "downloads"),
        fetcher,
        ...(progress === undefined ? {} : { onProgress: progress }),
        ...(signal === undefined ? {} : { signal })
      });
    }
  });
  if (await runtimeDataStore.hasPendingRecovery()) {
    await ensurePreviousHarnessExitedOnce(userDataPath);
  }
  await recoverRuntimeUpgrade(runtimeDataStore, {
    commitProfile: async (dshHome, releaseId) => {
      await recoverRuntimeManagedProfileTransaction(dshHome, runtimeEnvironment, {commitReleaseId: releaseId});
    },
    commitRelease: async releaseId => {
      if (runtimeManager === null) throw new Error("Runtime manager unavailable");
      await runtimeManager.recoverCommittedCandidate(releaseId);
    }
  });
  let release: ResolvedElectronRuntime;
  try {
    release = await runtimeManager.prepareForLaunch(state => runtimeProgressRenderer.schedule(state), {manualRetry});
    if (!release.harnessInstalled) {
      if (process.env.ARKME_UPRIGHT_SHELL === "0") {
        release = await runtimeManager.ensureHarnessInstalled(
          release.releaseId,
          state => runtimeProgressRenderer.schedule(state)
        );
      } else if (!hasStandaloneCoreBundle(release.standalonePluginPath)) {
        throw new BadRuntimeReleaseBlockedError(
          release.releaseId,
          runtimeEnvironment,
          "当前核心插件缺少独立运行组件（lib/standalone-core.js 或 lib/standalone-shell.js），请点击「重新加载运行环境」修复。"
        );
      }
    }
  } finally {
    await runtimeProgressRenderer.flush();
  }
  return launchRuntimeFromRelease(release);
}

function launchRuntimeFromRelease(release: ResolvedElectronRuntime): LaunchRuntime {
  return {
    dshBinPath: release.dshBinPath,
    arkmePluginPath: release.pluginPath,
    standalonePluginPath: release.standalonePluginPath,
    packageManagerBinPath: release.packageManagerBinPath,
    packageManagerCliPath: release.packageManagerCliPath,
    runtimeManaged: true,
    harnessInstalled: release.harnessInstalled,
    release
  };
}

async function initializeHarnessRuntime(
  runtime: LaunchRuntime,
  paths: HarnessLaunchPaths,
  onProfileTransaction: (transaction: RuntimeManagedProfileTransaction | undefined) => void,
  expectedGeneration?: number,
  onControllerCreated?: (created: DesktopController) => void
): Promise<void> {
  const controllerGeneration = expectedGeneration ?? dshEngineGeneration;
  assertDshGenerationActive(expectedGeneration);
  const packageManagerCommand = path.join(
    runtime.packageManagerBinPath,
    process.platform === "win32" ? "pnpm.cmd" : "pnpm"
  );
  await Promise.all([
    access(runtime.dshBinPath),
    access(path.join(runtime.arkmePluginPath, "lib", "index.js")),
    access(packageManagerCommand),
    access(runtime.packageManagerCliPath)
  ]);
  const dshVersion = await readDshPackageVersion(runtime.dshBinPath);
  const supportsAccountScope = await arkmePluginSupportsDesktopAccountScope(runtime.arkmePluginPath);
  if (supportsAccountScope !== paths.accountScopeRequired) {
    throw new Error("Harness fallback changed the DSH account-scope capability");
  }
  activeHarnessVersion = runtime.release?.manifest.artifacts.harness.version ?? dshVersion;
  startupPluginVersion = runtime.release?.manifest.artifacts.requiredPlugin.version;
  const versionReadGeneration = ++startupVersionReadGeneration;
  if (startupPluginVersion === undefined) {
    void readFile(path.join(runtime.arkmePluginPath, "package.json"), "utf8").then(text => {
      const metadata = JSON.parse(text);
      if (versionReadGeneration === startupVersionReadGeneration && typeof metadata.version === "string") {
        startupPluginVersion = metadata.version;
      }
    }).catch(() => undefined); // Optional telemetry metadata never delays launch.
  }
  const packageManagerEnvironment = withBundledPackageManagerEnvironment(
    startupEnvironment,
    runtime.packageManagerBinPath,
    process.execPath,
    runtime.packageManagerCliPath
  );
  if (paths.localSessionStore) {
    await assertPreviousHarnessExited(path.join(paths.userDataPath, "runtime-process.json"));
    const module = await import(pathToFileURL(path.join(runtime.arkmePluginPath, "lib", "local-session-store.js")).href) as {
      prepareLocalSessionStore(input: { dshHome: string; root: string; accountRef: string; environment: string; dshVersion: string }): Promise<void>
    };
    await module.prepareLocalSessionStore({ dshHome: paths.dshHome, ...paths.localSessionStore, environment: runtimeEnvironment, dshVersion: dshVersion ?? "" });
  }
  const provisionedProfile = await provisionArkmeWebProfile({
    dshHome: paths.dshHome,
    ...(paths.localSessionStore ? {localSessionStore: paths.localSessionStore} : {}),
    environment: runtimeEnvironment,
    pluginDir: runtime.arkmePluginPath,
    appVersion: app.getVersion(),
    ...(dshVersion === undefined ? {} : { dshVersion }),
    runtimeManaged: runtime.runtimeManaged,
    ...(masChannel || packagedLocalTest ? { forceEmbedded: true } : {}),
    ...(runtime.release === undefined ? {} : { runtimeReleaseId: runtime.release.releaseId }),
    ...(runtime.runtimeManaged || masChannel || packagedLocalTest ? {} : { packageManager: {
      executable: process.execPath,
      prefixArgs: [runtime.packageManagerCliPath],
      installArgs: ["--frozen-lockfile=false"],
      environment: packageManagerEnvironment
    } })
  });
  onProfileTransaction(provisionedProfile.runtimeTransaction);
  assertDshGenerationActive(expectedGeneration);
  logDiagnostic("profile-ready", { dshHome: paths.dshHome, source: runtime.runtimeManaged ? "release-set" : "development" });
  const desktopComputerName = await cachedDesktopComputerNamePromise;
  assertDshGenerationActive(expectedGeneration);
  const supervisor = new HarnessProcessSupervisor({
    // MAS x64 under Rosetta needs additional time to initialize the embedded runtime.
    ...(masChannel && process.arch === "x64" ? { startupTimeoutMs: 300_000 } : {}),
    ...(runtime.runtimeManaged ? {coreDependencyPolicy: {
      modulePath: path.join(path.dirname(resolveArkmePreloadPath(
        moduleDirectory, app.isPackaged, process.resourcesPath
      )), "harness-core-dependencies.js")
    }} : {}),
    processGuard: {
      modulePath: path.join(path.dirname(resolveArkmePreloadPath(
        moduleDirectory, app.isPackaged, process.resourcesPath
      )), "harness-process-lifetime.js"),
      receiptPath: path.join(paths.userDataPath, "runtime-process.json")
    },
    onAuthenticated: async authenticated => {
      if (harnessCookieInstaller === null) throw new Error("Harness browser session unavailable");
      await harnessCookieInstaller.install(authenticated);
      authenticated.signal.throwIfAborted();
      if (uprightShellMode) {
        assertDshGenerationActive(expectedGeneration);
        dshBackgroundAuthSession = authenticated;
        const dshOrigin = new URL(authenticated.url).origin;
        await updateStandaloneCoreDshTarget(
          standaloneCoreSupervisor,
          dshOrigin,
          harnessCookieHeader(authenticated),
          authenticated
        );
        authenticated.signal.addEventListener("abort", () => {
          if (dshBackgroundAuthSession === authenticated) {
            dshBackgroundAuthSession = null;
            void updateStandaloneCoreDshTarget(standaloneCoreSupervisor, null);
          }
        }, { once: true });
      } else {
        harnessAuthSession = authenticated;
        authenticated.signal.addEventListener("abort", () => {
          if (harnessAuthSession === authenticated) {
            harnessAuthSession = null;
            externalAiBridge.dispose();
          }
        }, { once: true });
      }
    },
    execPath: process.execPath,
    dshBinPath: runtime.dshBinPath,
    dshHome: paths.dshHome,
    logPath: paths.harnessLogPath,
    packageManagerBinPath: runtime.packageManagerBinPath,
    packageManagerCliPath: runtime.packageManagerCliPath,
    inheritedEnv: {
      ...startupEnvironment,
      ARKME_APP_VERSION: app.getVersion(),
      ...(desktopComputerName ? { ARKME_DESKTOP_COMPUTER_NAME: desktopComputerName } : {}),
      ...pluginHostEnvironment(masChannel, !app.isPackaged || packagedLocalTest ? paths.userDataPath : undefined),
      ...(uprightShellMode ? { ARKME_DSH_ENGINE_ONLY: "1" } : {}),
      ...(paths.localSessionStore ? {ARKME_LOCAL_SESSION_ROOT: paths.localSessionStore.root} : {}),
      ...(paths.accountScopeRequired && !uprightShellMode ? {
        ARKME_ACCOUNT_SCOPE_REQUIRED: "1",
      } : {}),
      ...(paths.accountScopeRequired ? {
        ARKME_DSH_RUNTIME_SCOPE_REF: paths.runtimeScopeRef
      } : {}),
      ...(runtime.runtimeManaged || masChannel ? { ARKME_RUNTIME_MANAGED: "1" } : {}),
      ...(runtime.release === undefined ? {} : { ARKME_RUNTIME_RELEASE_ID: runtime.release.releaseId })
    },
    ...(masChannel ? {} : { managedRestart: resolveManagedExtensionRestartPaths(
      runtime.arkmePluginPath,
      paths.dshHome,
      runtime.release?.releaseId
    ),
    ...(uprightShellMode ? {} : { validateRecoveredPage: (authenticated: HarnessAuthSession) => validateCandidateHarnessPage(runtime, authenticated, true) }),
    optionalExtensionRecovery: {
      dshHome: paths.dshHome,
      environment: runtimeEnvironment,
      ...(runtime.release === undefined ? {} : { runtimeReleaseId: runtime.release.releaseId })
    },
    }),
    ...(directoryPickerBridge === null ? {} : { directoryPickerBridge }),
    ...(!uprightShellMode && desktopCapabilityBridge !== null ? { desktopCapabilityBridge } : {})
  });
  assertDshGenerationActive(expectedGeneration);
  webBootSupervisor = supervisor;
  const createdController = new DesktopController(supervisor, {
    chooseWorkspace,
    ensureDefaultWorkspace: () => ensureDefaultWorkspace(paths.userDataPath),
    loadWorkspace: () => loadLastWorkspace(paths.settingsPath),
    renderState: state => (
      uprightShellMode && controllerGeneration !== dshEngineGeneration
        ? Promise.resolve()
        : renderState(state)
    ),
    saveWorkspace: workspacePath => saveLastWorkspace(paths.settingsPath, workspacePath)
  });
  controller = createdController;
  onControllerCreated?.(createdController);
  const initialized = await createdController.initialize();
  assertDshGenerationActive(expectedGeneration);
  logDiagnostic("controller-initialized", { initialized });
  if (!initialized) throw new Error("Harness controller initialization was cancelled");
}

/** The visible status page stays in place until all candidate commits succeed. */
async function releaseCandidateHarnessNavigation(): Promise<void> {
  holdCandidateNavigation = false;
  const ready = bufferedHarnessReadyState;
  bufferedHarnessReadyState = null;
  if (ready !== null) await renderState(ready);
  if (deferredAccountScopeRelaunch) {
    deferredAccountScopeRelaunch = false;
    scheduleAccountScopeRelaunch();
  }
}

async function validateCandidateHarnessPage(runtime: LaunchRuntime, authenticated: HarnessAuthSession, recoveringWebBoot = false): Promise<void> {
  const pkg = JSON.parse(await readFile(path.join(runtime.arkmePluginPath, "package.json"), "utf8")) as {
    arkme?: {desktopHarnessReady?: {version?: unknown}}
  };
  if (pkg.arkme?.desktopHarnessReady?.version !== 1) {
    throw new RuntimePluginReadinessError();
  }
  const window = mainWindow;
  if (window === null || window.isDestroyed()) throw new Error("Harness browser unavailable");
  const trial = new BrowserWindow({show: false, webPreferences: {
    backgroundThrottling: false,
    session: window.webContents.session,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    preload: resolveArkmePreloadPath(moduleDirectory, app.isPackaged, process.resourcesPath)
  }});
  const probeAbort = new AbortController();
  const trialSignal = AbortSignal.any([authenticated.signal, probeAbort.signal]);
  const probe = harnessPageReadiness.arm(trial.webContents.id, authenticated.url,
    trialSignal);
  // Handle early abort/rejection while loadURL is still in flight.
  void probe.ready.catch(() => undefined);
  const origin = new URL(authenticated.url).origin;
  let documentGeneration = 0;
  let localMountError: Error | undefined;
  trial.webContents.on("console-message", (_event, level, message) => {
    const failure = localHarnessMountFailure(level, message);
    if (failure === undefined) return;
    localMountError = failure;
    probeAbort.abort();
  });
  trial.webContents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) {
      documentGeneration += 1;
      harnessPageReadiness.navigation(trial.webContents.id);
    }
  });
  const guard = (event: Electron.Event, url: string) => {
    try { if (new URL(url).origin === origin) return; } catch { /* Reject malformed navigation. */ }
    event.preventDefault();
    probeAbort.abort();
  };
  trial.webContents.on("will-navigate", guard);
  trial.webContents.on("will-redirect", guard);
  trial.webContents.on("will-attach-webview", event => event.preventDefault());
  trial.webContents.setWindowOpenHandler(() => ({action: "deny"}));
  trial.webContents.on("render-process-gone", () => probeAbort.abort());
  trial.webContents.on("preload-error", () => probeAbort.abort());
  trial.once("closed", () => probeAbort.abort());
  try {
    if (activeAccountScope === null || !await desktopSessionSelection.prepare(
      trial.webContents.id, authenticated.url, activeAccountScope, false
    )) throw new Error("DSH trial session selection was superseded");
    await Promise.all([trial.loadURL(authenticated.url), probe.ready]);
    if (recoveringWebBoot) {
      const failure: unknown = await trial.webContents.executeJavaScriptInIsolatedWorld(1001, [
        {code: `(${observeWebBootFailure.toString()})(true)`}
      ]);
      if (typeof failure === "string") throw new Error(failure);
    }
    const verifiedGeneration = documentGeneration;
    await settleHarnessPageRendering(script => trial.webContents.executeJavaScript(script), trialSignal);
    if (documentGeneration !== verifiedGeneration) throw new Error("Harness page changed during validation");
    trialSignal.throwIfAborted();
    authenticated.signal.throwIfAborted();
  } catch (error) {
    throw localMountError ?? error;
  } finally {
    desktopSessionSelection.invalidate(trial.webContents.id);
    probe.dispose();
    if (!trial.isDestroyed()) trial.destroy();
  }
}

async function readDshPackageVersion(dshBinPath: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(
      await readFile(path.join(path.dirname(dshBinPath), "..", "package.json"), "utf8")
    ) as { version?: unknown };
    return typeof manifest.version === "string" && manifest.version.trim() !== ""
      ? manifest.version.trim()
      : undefined;
  } catch (error) {
    logDiagnostic("dsh-version-read-failed", error);
    return undefined;
  }
}

async function installAppUpdateController(currentVersionCode: number): Promise<void> {
  if (packagedLocalTest || masChannel) return;
  const target = resolveSupportedAppUpdateTarget(process.platform, process.arch);
  if (target === null) return;
  const receiptPath = resolveAppUpdateInstallReceiptPath(app.getPath("userData"));
  const reconciliation = await reconcilePendingAppUpdateInstall(receiptPath, currentVersionCode);
  if (reconciliation.outcome !== "none") {
    logDiagnostic(`app-update-install-${reconciliation.outcome}`, reconciliation.target);
  }
  const inAppInstallSupported = app.isPackaged
    && (target.platform === "darwin" || target.platform === "win32");
  let installStoppedServices = false;
  appUpdateController = new ArkmeAppUpdateController({
    appId: appIdentity.appId,
    currentVersion: app.getVersion(),
    currentVersionCode,
    serviceBaseUrl: runtimeServiceConfig.serviceBaseUrl,
    platform: target.platform,
    arch: target.arch,
    ...(reconciliation.outcome === "incomplete"
      ? { previousInstallFailure: reconciliation.target }
      : {}),
    ...(inAppInstallSupported && target.platform === "win32" && appIdentity.appId === "cc.jiwo.arkme" ? {
      checkInstallEligibility: async (installTarget: { version: string; versionCode: number }) => {
        const result = await inspectWindowsUpdateEligibility({
          executablePath: app.getPath("exe"),
          scriptPath: path.join(process.resourcesPath, "app.asar.unpacked", "dist", "windows-update-admission.ps1"),
          target: installTarget,
        });
        logDiagnostic("app-update-admission", { ...result, versionCode: installTarget.versionCode });
        return result.eligible;
      },
    } : {}),
    ...(inAppInstallSupported ? {
      createUpdater: (feedURL: string, targetVersion: string) => createElectronAppUpdater(
        target.platform as "darwin" | "win32",
        feedURL,
        targetVersion
      ),
      installUpdate: async (installTarget: { version: string; versionCode: number }, launchInstaller: () => void) => {
        installStoppedServices = false;
        const safetyGate = await prepareDesktopSafeRestart("安装客户端更新");
        if (!safetyGate.ok) {
          throw new Error(safetyGate.blockedReason);
        }
        clearRuntimeTransientRetryTimer();
        try {
          await writePendingAppUpdateInstall(receiptPath, installTarget);
          await stopHarnessForExit({ mode: "update" });
          installStoppedServices = true;
          await closeDirectoryPickerForExit().catch(error => logDiagnostic("app-update-directory-picker-close-failed", error));
          await closeDesktopCapabilitiesForExit().catch(error => logDiagnostic("app-update-desktop-capabilities-close-failed", error));
          clearNativeBadgeForExit();
          if (appQuitGuard !== null && !appQuitGuard.allowImmediateQuit()) {
            throw new Error("应用正在退出，已取消安装更新");
          }
          launchInstaller();
        } catch (error) {
          safetyGate.releaseGuard();
          restoreDesktopLifecycleAfterCancelledExit();
          await clearPendingAppUpdateInstall(receiptPath).catch(clearError => {
            logDiagnostic("app-update-install-receipt-clear-failed", clearError);
          });
          throw error;
        }
      }
    } : {})
  });
  appUpdateNotices.attach(appUpdateController);
  runtimeUpdateNotices.setAppUpdateState(appUpdateController.snapshotNow());
  appUpdateController.subscribe(snapshot => {
    runtimeUpdateNotices.setAppUpdateState(snapshot);
    if (snapshot.status === "installing") {
      runtimeRefreshAbort?.abort();
    }
    if (snapshot.status === "failed" && snapshot.failureStage === "install") {
      const shouldRestart = installStoppedServices;
      installStoppedServices = false;
      const restored = restoreDesktopLifecycleAfterCancelledExit();
      if (restored && shouldRestart && appQuitGuard?.isQuitting() !== true && standaloneCoreSupervisor === null && controller === null && mainWindow !== null && !mainWindow.isDestroyed()) {
        enqueueAction(async () => {
          if (!appExitRequested && appQuitGuard?.isQuitting() !== true && standaloneCoreSupervisor === null && controller === null) {
            await bootstrap(true);
          }
        });
      }
    }
    if (snapshot.status !== "downloading") logDiagnostic("app-update-state", {
      status: snapshot.status, versionCode: snapshot.latestVersionCode, failureStage: snapshot.failureStage, error: snapshot.error
    });
  });
}

function checkAutomaticUpdates(source: AutomaticUpdateCheckSource): void {
  checkAppUpdateIfStale(source);
  checkRuntimeUpdateIfStale(source);
}

function checkAppUpdateIfStale(source: AutomaticUpdateCheckSource): void {
  if (!automaticUpdateChecksEnabled) {
    logDiagnostic("app-update-background-check-disabled", { source });
    return;
  }
  const updateController = appUpdateController;
  if (updateController === null) {
    logDiagnostic("app-update-background-check-unavailable", { source });
    return;
  }
  const before = updateController.snapshotNow();
  const task = source === "startup"
    ? updateController.prepareNow()
    : updateController.prepareIfStale(AUTOMATIC_UPDATE_CHECK_INTERVAL_MS);
  const after = updateController.snapshotNow();
  const outcome = after.status === "checking"
    ? before.status === "checking" ? "joined" : "started"
    : before.status === "downloading" || before.status === "downloaded"
      ? "download-state-skipped"
      : "cooldown-skipped";
  logDiagnostic("app-update-background-check-scheduled", { source, outcome, status: after.status });
  if (outcome.endsWith("-skipped")) return;
  void task.then(snapshot => {
    logDiagnostic("app-update-background-check-complete", { source, status: snapshot.status });
  }).catch((error: unknown) => {
    logDiagnostic("app-update-background-check-failed", {
      source,
      error: error instanceof Error ? error.stack ?? error.message : String(error)
    });
  });
}

function scheduleRuntimeTransientRetryTimer(manager: ElectronRuntimeManager): void {
  if (appExitRequested || runtimeResetInProgress || runtimeRefreshActive || appUpdateNotices.isInstalling()) return;
  const delayMs = manager.nextTransientRetryDelayMs();
  if (delayMs === undefined) return;
  clearRuntimeTransientRetryTimer();
  runtimeTransientRetryTimer = setTimeout(() => {
    runtimeTransientRetryTimer = null;
    checkRuntimeUpdateIfStale("window-focus");
  }, Math.max(1_000, delayMs));
}

function triggerManualRuntimeStageRetry(): void {
  if (runtimeResetInProgress || runtimeRefreshActive || appExitRequested || appUpdateNotices.isInstalling()) return;
  const manager = runtimeManager;
  if (manager === null) return;
  clearRuntimeTransientRetryTimer();
  void stageRuntimeUpdateInBackground({
    attemptId: randomUUID(),
    coordinator: runtimeUpdateNotices,
    stageLatest: progress => manager.stageLatest(progress),
    markInstallingImmediately: true
  }).then(result => {
    logDiagnostic("runtime-background-check-complete", { source: "manual-retry", result });
  }).catch(error => {
    logDiagnostic("runtime-background-check-failed", {
      source: "manual-retry",
      error: error instanceof Error ? error.stack ?? error.message : String(error)
    });
    if (isRetryableRuntimeStageError(error)) {
      scheduleRuntimeTransientRetryTimer(manager);
    }
  });
}

function checkRuntimeUpdateIfStale(source: AutomaticUpdateCheckSource): void {
  if (runtimeResetInProgress || runtimeRefreshActive) return;
  if (!automaticUpdateChecksEnabled) {
    logDiagnostic("runtime-background-check-disabled", { source });
    return;
  }
  const manager = runtimeManager;
  if (manager === null) {
    logDiagnostic("runtime-background-check-unavailable", { source });
    return;
  }
  void stageRuntimeUpdateInBackground({
    attemptId: randomUUID(),
    coordinator: runtimeUpdateNotices,
    stageLatest: progress => manager.stageLatestIfStale(
      AUTOMATIC_UPDATE_CHECK_INTERVAL_MS,
      progress
    )
  }).then(result => {
    if (result !== "throttled") {
      clearRuntimeTransientRetryTimer();
    }
    logDiagnostic(
      result === "throttled"
        ? "runtime-background-check-cooldown-skipped"
        : "runtime-background-check-complete",
      { source, result }
    );
  }).catch(error => {
    logDiagnostic("runtime-background-check-failed", {
      source,
      error: error instanceof Error ? error.stack ?? error.message : String(error)
    });
    if (isRetryableRuntimeStageError(error)) {
      scheduleRuntimeTransientRetryTimer(manager);
    }
  });
}

function appUpdateSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) {
  return {
    webContentsId: event.sender.id,
    isMainFrame: event.senderFrame !== null && event.senderFrame === event.sender.mainFrame,
    url: event.senderFrame?.url ?? ""
  };
}

function isCurrentAppUpdateSender(event: Electron.IpcMainInvokeEvent): boolean {
  const senderFrame = event.senderFrame;
  return senderFrame !== null
    && senderFrame === event.sender.mainFrame
    && isCurrentHarnessSender(event.sender.id, senderFrame.url);
}

const desktopBranding = new DesktopBranding(appIdentity, brand => {
  const icon = nativeImage.createFromPath(path.join(moduleDirectory, "ui", "branding", brand.icon));
  if (icon.isEmpty()) throw new Error(`Missing bundled brand icon: ${brand.icon}`);
  // Validate the bundled image before changing any native presentation.
  if (process.platform === "darwin") app.dock?.setIcon(icon);
  appName = brand.name;
  app.setName(appName);
  app.setAboutPanelOptions({ applicationName: appName, iconPath: path.join(moduleDirectory, "ui", "branding", brand.icon) });
  if (mainWindow !== null && !mainWindow.isDestroyed()) mainWindow.setTitle(appName);
  installApplicationMenu();
});
registerDesktopBrandingIpc<Electron.IpcMainInvokeEvent | Electron.IpcMainEvent>(ipcMain, desktopBranding, (event, write) => {
  const sender = appUpdateSender(event);
  if (!sender.isMainFrame || sender.webContentsId !== mainWindow?.webContents.id) return false;
  return isCurrentHarnessSender(sender.webContentsId, sender.url) || (!write && sender.url.split("?")[0] === statusPageUrl);
}, error => { logDiagnostic("desktop-branding-failed", error); });

let activeRuntimeOwnsDesktopTheme = false;

function syncDesktopNativeTheme(theme: DesktopThemePreference | undefined): void {
  applyNativeThemeSource(nativeTheme, theme);
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    mainWindow.setBackgroundColor(resolveNativeWindowBackgroundColor(nativeTheme.shouldUseDarkColors));
  }
}

function setActiveRuntimeOwnsDesktopTheme(enabled: boolean): void {
  activeRuntimeOwnsDesktopTheme = enabled;
  syncDesktopNativeTheme(enabled ? desktopPreferencesStore.read().theme : "system");
}

function broadcastPresentationPreferencesChanged(value: PresentationPreferences): void {
  if (activeHarnessOrigin === null) return;
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || window.webContents.isDestroyed?.() === true || window.webContents.isCrashed?.() === true) continue;
    const frameUrl = window.webContents.mainFrame?.url;
    if (!frameUrl) continue;
    try {
      if (new URL(frameUrl).origin !== activeHarnessOrigin) continue;
      window.webContents.send(PRESENTATION_PREFERENCES_CHANGED_CHANNEL, value);
    } catch { /* Ignore windows mid-navigation or with non-URL origins. */ }
  }
}

registerPresentationPreferencesIpc<Electron.IpcMainEvent>(ipcMain, desktopPreferencesStore, (event, write) => {
  if (event.senderFrame === null || event.senderFrame !== event.sender.mainFrame || activeHarnessOrigin === null) return false;
  try {
    if (new URL(event.senderFrame.url).origin !== activeHarnessOrigin) return false;
    return write ? isCurrentHarnessSender(event.sender.id, event.senderFrame.url)
      : BrowserWindow.getAllWindows().some(window => !window.isDestroyed() && window.webContents.id === event.sender.id);
  } catch { return false; }
}, {
  themeEnabled: () => activeRuntimeOwnsDesktopTheme,
  onUpdated: updated => {
    if (activeRuntimeOwnsDesktopTheme) {
      syncDesktopNativeTheme(updated.theme);
    }
    broadcastPresentationPreferencesChanged(updated);
  },
});

const callWindow = installCallWindow({
  main: () => mainWindow,
  origin: () => activeHarnessOrigin,
  preload: path.join(path.dirname(resolveArkmePreloadPath(moduleDirectory, app.isPackaged, process.resourcesPath)), 'call-preload.cjs'),
  onDiagnostic: logDiagnostic,
});

const conversationWindows = installConversationWindowIpc({
  main: () => mainWindow,
  origin: () => activeHarnessOrigin,
  scope: () => JSON.stringify([activeHarnessOrigin, activeAccountScope?.dshHome]),
  draftsDirectory: () => activeAccountScope ? path.join(path.dirname(activeAccountScope.settingsPath), 'conversation-drafts') : null,
  onDraftSaveError: error => logDiagnostic('conversation-draft-save-failed', error),
  preload: () => resolveArkmePreloadPath(moduleDirectory, app.isPackaged, process.resourcesPath),
  canOpen: () => !appExitRequested && !appUpdateNotices.isInstalling() && appQuitGuard?.isQuitting() !== true,
});

const longArticleWindows = installLongArticleWindowIpc({
  conversationSender: id => conversationWindows.isActive(id),
  changed: () => conversationWindows.publish(-1, {kind: 'changed'}),
  main: () => mainWindow,
  origin: () => activeHarnessOrigin,
  scope: () => JSON.stringify([activeHarnessOrigin, activeAccountScope?.dshHome, accountScopeReady]),
  preload: () => resolveArkmePreloadPath(moduleDirectory, app.isPackaged, process.resourcesPath),
  onQuitTimeout: windowIds => logDiagnosticSync("long-article-quit-timeout", { windowIds }),
  onQuitWaiting: windowIds => logDiagnostic("long-article-quit-waiting-user", { windowIds }),
  canOpen: () => !appExitRequested && !appUpdateNotices.isInstalling() && appQuitGuard?.isQuitting() !== true,
});

const miniAppWindows = installMiniAppWindowIpc({
  conversationSender: id => conversationWindows.isActive(id),
  main: () => mainWindow,
  origin: () => activeHarnessOrigin,
  scope: () => JSON.stringify([activeHarnessOrigin, activeAccountScope?.dshHome, accountScopeReady]),
  preload: () => resolveArkmePreloadPath(moduleDirectory, app.isPackaged, process.resourcesPath),
  appName: () => appName,
  canOpen: () => {
    if (appExitRequested) return { ok: false, reason: "应用正在退出，无法打开小程序" };
    if (desktopDeviceLock?.protected === true) return { ok: false, reason: "设备已锁定，请解锁后再打开小程序" };
    if (runtimeRefreshActive) return { ok: false, reason: "正在刷新运行环境，请稍后再试" };
    return { ok: true };
  },
});

const docsMiniAppAssets = resolveDocsMiniAppAssetPaths(moduleDirectory, app.isPackaged, process.resourcesPath);
const docsMiniAppWindow = installDocsMiniAppWindowIpc({
  conversationSender: id => conversationWindows.isActive(id),
  main: () => mainWindow,
  origin: () => activeHarnessOrigin,
  allowTestOrigin: () => runtimeEnvironment !== "prod",
  docsPreload: () => docsMiniAppAssets.docsPreload,
  toolbarPreload: () => docsMiniAppAssets.toolbarPreload,
  toolbarHtmlPath: () => docsMiniAppAssets.toolbarHtmlPath,
  appName: () => appName,
  canOpen: () => {
    if (appExitRequested) return { ok: false, reason: "应用正在退出，无法打开即我文档" };
    if (desktopDeviceLock?.protected === true) return { ok: false, reason: "设备已锁定，请解锁后再打开即我文档" };
    if (runtimeRefreshActive) return { ok: false, reason: "正在刷新运行环境，请稍后再试" };
    return { ok: true };
  },
});

const arkoQuickWindow = installArkoQuickWindow({
  main: () => mainWindow,
  origin: () => activeHarnessOrigin,
  preload: () => resolveArkmePreloadPath(moduleDirectory, app.isPackaged, process.resourcesPath),
  isBlocked: () => desktopDeviceLock?.protected === true || !accountScopeReady,
  isAllowedWindow: id =>
    desktopDeviceLock?.protected !== true
    && accountScopeReady
    && (id === mainWindow?.webContents.id || conversationWindows.isActive(id) || miniAppWindows.isActive(id)),
  onLog: (event, detail) => logDiagnostic(event, detail),
});

ipcMain.on("arkme-session-selection:bootstrap", event => {
  event.returnValue = desktopSessionSelection.bootstrap(appUpdateSender(event));
});
ipcMain.handle("arkme-session-selection:save", (event, value: unknown) => {
  if (!accountScopeReady || !isCurrentAppUpdateSender(event)) return false;
  return desktopSessionSelection.save(appUpdateSender(event), value).catch(error => {
    logDiagnostic("session-selection-save-failed", error);
    throw error;
  });
});

const readDesktopDevice = createDesktopDeviceReader();
const recordingFiles = new DesktopRecordingFiles(bookmark => { const stop = app.startAccessingSecurityScopedResource(bookmark); return () => { stop(); }; });
const recordingPicker = new NativeRecordingPicker((owner, defaultPath) => dialog.showOpenDialog(owner, {
  ...(defaultPath ? { defaultPath } : {}),
  properties: ['openFile', 'multiSelections'],
  filters: [{ name: '录音', extensions: ['wav', 'mp3', 'm4a'] }],
  securityScopedBookmarks: process.mas === true,
}), details => logDiagnostic('native-recording-file-picker', details));
function recordingFilesContext(event: Electron.IpcMainInvokeEvent, accountKey?: string): RecordingFilesContext {
  const scope = activeAccountScope;
  const origin = activeHarnessOrigin;
  const authenticated = harnessAuthSession;
  const document = event.senderFrame;
  const valid = () => accountScopeReady && activeAccountScope === scope && activeHarnessOrigin === origin
    && harnessAuthSession === authenticated && authenticated !== null && !authenticated.signal.aborted
    && !event.sender.isDestroyed() && event.sender.mainFrame === document && isCurrentAppUpdateSender(event);
  if (!scope || scope.owner.kind !== 'account' || !origin || !authenticated || !valid()) throw new Error('请在已登录的主窗口导入录音');
  if (accountKey !== undefined) {
    const match = /^(prod|test):(\d+)$/.exec(accountKey);
    if (!match || match[1] !== runtimeEnvironment || createHash('sha256').update(`arkme-dsh-account-scope-v1\n${Number(match[2])}`).digest('hex') !== scope.owner.accountRef) throw new Error('导入队列账号不匹配');
  }
  return { directory: path.dirname(scope.settingsPath), origin, cookie: harnessCookieHeader(authenticated), valid };
}
ipcMain.handle('arkme-recording-import:list', (event, accountKey: string) => recordingFiles.list(recordingFilesContext(event, accountKey), accountKey));
ipcMain.handle('arkme-recording-import:change', (event, accountKey: string, upserts, removals) => recordingFiles.change(recordingFilesContext(event, accountKey), accountKey, upserts, removals));
ipcMain.handle('arkme-recording-import:pick', async event => {
  const context = recordingFilesContext(event);
  const owner = mainWindow;
  if (!owner) throw new Error('录音导入窗口已关闭');
  const selected = await recordingPicker.pick(owner, context.valid, context.directory);
  if (selected.canceled) return [];
  return await recordingFiles.capture(context, selected.filePaths, selected.bookmarks);
});
ipcMain.handle('arkme-recording-import:capture', (event, paths: string[]) => {
  if (process.mas) throw new Error('请点击选择文件，以保存重启后的文件授权');
  return recordingFiles.capture(recordingFilesContext(event), paths);
});
ipcMain.handle('arkme-recording-import:stat', (event, token: string) => recordingFiles.stat(recordingFilesContext(event), token));
ipcMain.handle('arkme-recording-import:read', (event, token: string, start: number, end: number) => recordingFiles.read(recordingFilesContext(event), token, start, end));
ipcMain.handle('arkme-recording-import:upload', (event, token: string, request) => recordingFiles.upload(recordingFilesContext(event), token, request));
ipcMain.handle('arkme-recording-import:cancel', (event, id: string) => recordingFiles.cancel(recordingFilesContext(event), id));

function authenticatedConversationContext(event: Electron.IpcMainInvokeEvent, accountKey: unknown) {
  const scope = activeAccountScope, origin = activeHarnessOrigin, authenticated = harnessAuthSession;
  const frame = event.senderFrame;
  const valid = () => scope !== null && scope.owner.kind === 'account' && activeAccountScope === scope
    && origin !== null && activeHarnessOrigin === origin && authenticated !== null && harnessAuthSession === authenticated
    && !authenticated.signal.aborted && !event.sender.isDestroyed() && event.sender.mainFrame === frame
    && videoClipboardIdentityAllowed({ accountKey, accountRef: scope.owner.accountRef, environment: runtimeEnvironment,
      origin, frameUrl: frame?.url ?? '', mainFrame: frame !== null && frame === event.sender.mainFrame,
      mainOwner: mainWindow?.webContents === event.sender, conversationOwner: conversationWindows.isActive(event.sender.id),
      ready: accountScopeReady, locked: desktopDeviceLock?.protected === true });
  if (!valid() || !scope || !origin || !authenticated || !frame || typeof accountKey !== 'string') throw new Error('请在已登录的会话窗口操作');
  return { scope, origin, authenticated, frame, accountKey, valid };
}

ipcMain.handle('arkme-chat:read-local', (event, accountKey: unknown, input: unknown) => {
  const { origin, authenticated, valid, accountKey: validatedAccountKey } = authenticatedConversationContext(event, accountKey);
  return readLocalChat({ origin, cookie: harnessCookieHeader(authenticated), signal: authenticated.signal, valid }, validatedAccountKey, input);
});

function videoClipboardContext(event: Electron.IpcMainInvokeEvent, accountKey: unknown): VideoClipboardContext {
  const { scope, origin, authenticated, frame, accountKey: validatedAccountKey, valid } = authenticatedConversationContext(event, accountKey);
  const owner = BrowserWindow.fromWebContents(event.sender);
  if (!owner || owner.isDestroyed()) throw new Error('视频复制窗口已关闭');
  return { accountKey: validatedAccountKey, directory: path.join(app.getPath('userData'), 'video-clipboard'),
    origin, cookie: harnessCookieHeader(authenticated), scope: JSON.stringify([scope.dshHome, origin, videoClipboardSession(authenticated)]), sender: frame,
    windowHandle: owner.getNativeWindowHandle(), valid,
    watchInvalidation(invalidate) {
      const navigation = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean) => { if (mainFrame && !inPlace) invalidate(); };
      event.sender.on('did-start-navigation', navigation);
      event.sender.once('render-process-gone', invalidate); event.sender.once('destroyed', invalidate);
      authenticated.signal.addEventListener('abort', invalidate, { once: true });
      return () => {
        event.sender.off('did-start-navigation', navigation); event.sender.off('render-process-gone', invalidate); event.sender.off('destroyed', invalidate);
        authenticated.signal.removeEventListener('abort', invalidate);
      };
    } };
}
const videoRequestAccount = (value: unknown): unknown => value && typeof value === 'object' && 'accountKey' in value ? value.accountKey : undefined;
ipcMain.handle('arkme-video-clipboard:begin', (event, request: unknown) => {
  const context = videoClipboardContext(event, videoRequestAccount(request));
  videoClipboard ??= new DesktopVideoClipboard(createNativeVideoClipboard());
  videoClipboard.begin(context, request);
});
ipcMain.handle('arkme-video-clipboard:copy', (event, request: unknown) => {
  const context = videoClipboardContext(event, videoRequestAccount(request));
  if (!videoClipboard) throw new Error('请重新点击复制视频');
  return videoClipboard.copy(context, request);
});
ipcMain.handle('arkme-video-clipboard:cancel', (event, requestId: unknown) => {
  // Cancel is capability-local: it may only release this trusted frame's click.
  if (event.senderFrame === null || event.senderFrame !== event.sender.mainFrame) return;
  const scope = activeAccountScope, origin = activeHarnessOrigin, authenticated = harnessAuthSession;
  if (!scope || !origin || !authenticated) return;
  videoClipboard?.cancel({ sender: event.senderFrame, scope: JSON.stringify([scope.dshHome, origin, videoClipboardSession(authenticated)]) }, requestId);
});
function bringArkmeToFront(): void {
  if (process.platform === "darwin") {
    app.focus({ steal: true });
  }
  focusMainWindow();
}

const externalAiBridge = new DesktopExternalAiBridge({
  environment: runtimeEnvironment,
  openExternal: url => shell.openExternal(url),
  onAppFocusRequested: bringArkmeToFront
});
const isTrustedExternalAiSender = (event: Electron.IpcMainInvokeEvent): boolean => (
  isCurrentAppUpdateSender(event)
  && accountScopeReady
  && activeAccountScope?.owner.kind === "account"
  && harnessAuthSession !== null
  && !harnessAuthSession.signal.aborted
  && !event.sender.isDestroyed()
  && event.senderFrame !== null
  && event.senderFrame === event.sender.mainFrame
  && desktopDeviceLock?.protected !== true
);
const makeExternalAiTrustGuard = (event: Electron.IpcMainInvokeEvent) => {
  if (!isTrustedExternalAiSender(event)) return { isValid: () => false };
  const expectedScope = activeAccountScope;
  const expectedOrigin = activeHarnessOrigin;
  const expectedAuthSession = harnessAuthSession;
  const expectedFrame = event.senderFrame;
  const sender = event.sender;
  return {
    isValid: () => (
      accountScopeReady
      && desktopDeviceLock?.protected !== true
      && activeHarnessOrigin === expectedOrigin
      && activeAccountScope === expectedScope
      && expectedScope?.owner.kind === "account"
      && expectedAuthSession !== null
      && harnessAuthSession === expectedAuthSession
      && !expectedAuthSession.signal.aborted
      && !sender.isDestroyed()
      && sender.mainFrame === expectedFrame
      && isCurrentAppUpdateSender(event)
    ),
    ...(expectedAuthSession ? { signal: expectedAuthSession.signal } : {}),
    watchInvalidation: (onInvalidated: () => void) => {
      const navigation = (_navEvent: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean) => {
        if (mainFrame && !inPlace) onInvalidated();
      };
      const destroyed = () => onInvalidated();
      sender.on("did-start-navigation", navigation);
      sender.once("destroyed", destroyed);
      return () => {
        if (!sender.isDestroyed()) {
          sender.removeListener("did-start-navigation", navigation);
          sender.removeListener("destroyed", destroyed);
        }
      };
    }
  };
};
ipcMain.handle("arkme-workbuddy:open-connector", event => openWorkBuddyConnector(
  isTrustedExternalAiSender(event),
  url => shell.openExternal(url)
));
ipcMain.handle("arkme-external-ai:detect-tools", event => externalAiBridge.detectTools(
  isTrustedExternalAiSender(event)
));
ipcMain.handle("arkme-external-ai:connect-codex", event => externalAiBridge.connectCodex(
  makeExternalAiTrustGuard(event)
));
ipcMain.handle("arkme-external-ai:wait-codex-completion", (event, requestId: unknown) => externalAiBridge.waitCodexCompletion(
  makeExternalAiTrustGuard(event),
  requestId
));
ipcMain.handle("arkme-external-ai:cancel-codex-connect", (event, requestId: unknown) => externalAiBridge.cancelCodexConnect(
  isTrustedExternalAiSender(event),
  requestId
));
ipcMain.handle("arkme-external-ai:open-claude-connectors", event => externalAiBridge.openClaudeConnectors(
  makeExternalAiTrustGuard(event)
));
ipcMain.handle("arkme-external-ai:open-today-connector", event => externalAiBridge.openTodayConnector(
  makeExternalAiTrustGuard(event)
));
ipcMain.handle("arkme-external-ai:focus-app", event => externalAiBridge.focusApp(
  isTrustedExternalAiSender(event)
));
ipcMain.handle("arkme-desktop:directory-badge", (event, count: unknown) => (
  isCurrentAppUpdateSender(event) && nativeBadges.applyDirectoryCount(count).accepted
));
ipcMain.handle("arkme-desktop:device-snapshot", event => (
  (isCurrentAppUpdateSender(event) || (event.senderFrame === event.sender.mainFrame && conversationWindows.isActive(event.sender.id))) ? readDesktopDevice() : null
));

let screenshotIpcInstalled = false;
function createMainWindow(): void {
  if (!screenshotIpcInstalled) {
    screenshotIpcInstalled = true;
    const screenshotShortcut = installScreenshotShortcut({capture:owner=>screenshotIpc.captureClipboard(owner),main:()=>mainWindow,origin:()=>activeHarnessOrigin,allowed:id=>desktopDeviceLock?.protected !== true && accountScopeReady && (id===mainWindow?.webContents.id || conversationWindows.isActive(id))});
    const screenshotIpc = installScreenshotIpc({
      editorPreload: () => path.join(path.dirname(resolveArkmePreloadPath(moduleDirectory, app.isPackaged, process.resourcesPath)), 'screenshot-preload.cjs'),
      blocked: () => desktopDeviceLock?.protected === true || screenshotShortcut.isRecording(),
      main: () => mainWindow, origin: () => activeHarnessOrigin,
      scope: () => JSON.stringify([activeHarnessOrigin, activeAccountScope?.dshHome, accountScopeReady]),
      preload: () => resolveArkmePreloadPath(moduleDirectory, app.isPackaged, process.resourcesPath),
      allowed: id => desktopDeviceLock?.protected !== true && accountScopeReady && (id === mainWindow?.webContents.id || conversationWindows.isActive(id)),
    });
  }

  mainRendererGone = false;
  if (mainRendererRecoveryTimer !== null) {
    clearTimeout(mainRendererRecoveryTimer);
    mainRendererRecoveryTimer = null;
    mainRendererRecoveryTimerGeneration = null;
  }
  // Apply persisted appearance before constructing the window so cold startup
  // and macOS window recreation paint the right native chrome and background.
  // Before runtime resolution completes, prefer the durable theme; once an
  // unsupported rollback plugin or non-upright DSH shell is active, stick to system.
  syncDesktopNativeTheme(
    activeLaunchRuntime === null || activeRuntimeOwnsDesktopTheme
      ? desktopPreferencesStore.read().theme
      : "system"
  );
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 310,
    minHeight: 640,
    show: false,
    title: appName,
    backgroundColor: resolveNativeWindowBackgroundColor(nativeTheme.shouldUseDarkColors),
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: resolveArkmePreloadPath(moduleDirectory, app.isPackaged, process.resourcesPath),
      sandbox: true,
      webSecurity: true
    }
  });
  logUprightTiming("window-created", { dark: nativeTheme.shouldUseDarkColors });
  if (!nativeThemeListenerInstalled) {
    nativeThemeListenerInstalled = true;
    nativeTheme.on("updated", () => {
      if (mainWindow !== null && !mainWindow.isDestroyed()) {
        mainWindow.setBackgroundColor(resolveNativeWindowBackgroundColor(nativeTheme.shouldUseDarkColors));
      }
    });
  }

  harnessCookieInstaller = new HarnessCookieInstaller(mainWindow.webContents.session.cookies);
  if (process.platform === "darwin") {
    const drag = new MacPointerWindowDrag(process.platform, mainWindow);
    macPointerWindowDrag = drag;
    mainWindow.on("blur", () => drag.cancel());
    mainWindow.on("hide", () => drag.cancel());
    mainWindow.on("minimize", () => drag.cancel());
    mainWindow.on("maximize", () => drag.cancel());
    mainWindow.on("enter-full-screen", () => drag.cancel());
    mainWindow.on("closed", () => drag.cancel());
    mainWindow.webContents.on("did-start-navigation", () => drag.cancel());
  }
  installHarnessPermissionPolicy(mainWindow.webContents.session, {
    isLocationWebContents: id => longArticleWindows.isActive(id) && longArticleWindows.context(id)?.surface === "location",
    isMediaWebContents: id => callWindow.isCallWebContents(id) || conversationWindows.isActive(id) || arkoQuickWindow.isActive(id),
    isDeviceLocked: () => desktopDeviceLock?.protected === true,
    getActiveHarnessOrigin: () => activeHarnessOrigin,
    getMainWebContentsId: () => {
      const window = mainWindow;
      return window === null || window.isDestroyed() ? null : window.webContents.id;
    },
    diagnostic: details => { logDiagnostic("permission-decision", details); }
  });

  const statusWindow = mainWindow;
  renderRuntimeProgressPage = createRuntimeProgressPageRenderer({
    getCurrentUrl: () => statusWindow.webContents.getURL(),
    loadUrl: async url => { await statusWindow.loadURL(url); },
    sendProgress: progress => {
      safeSendToWindow(statusWindow, RUNTIME_STATUS_PROGRESS_CHANNEL, progress);
    }
  }, statusHtmlPath, runtimeEnvironment);

  lockWindowTitle(mainWindow, appName);
  mainWindow.on('close', event => { if (!conversationQuitPrepared && !allowMainWindowNativeClose) { event.preventDefault(); app.quit(); } });
  mainWindow.webContents.on("will-prevent-unload", event => {
    if (cancelMainWindowQuitConfirm !== null && appQuitGuard?.getMode() !== "signal") {
      cancelMainWindowQuitConfirm("prevented");
      logDiagnosticSync("app-quit-blocked-by-beforeunload", { allowed: true, phase: "preflight" });
      return;
    }
    const allowed = appQuitGuard?.notifyBeforeUnloadPrevented() ?? true;
    if (allowed) releaseQuitRefreshGuardLease();
    else event.preventDefault();
    logDiagnosticSync("app-quit-blocked-by-beforeunload", { allowed });
  });
  mainWindow.on('closed', () => callWindow.dispose());
  mainWindow.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) callWindow.dispose(); });
  mainWindow.webContents.on('render-process-gone', () => callWindow.dispose());
  mainWindow.on('closed', () => { conversationWindows.closeAll(); miniAppWindows.closeAll(); docsMiniAppWindow.closeAll(); arkoQuickWindow.invalidate(); });
  mainWindow.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) { conversationWindows.closeAll(); miniAppWindows.closeAll(); docsMiniAppWindow.closeAll(); arkoQuickWindow.invalidate(); } });
  mainWindow.webContents.on('render-process-gone', () => { conversationWindows.closeAll(); miniAppWindows.closeAll(); docsMiniAppWindow.closeAll(); arkoQuickWindow.invalidate(); });
  installNavigationPolicy(mainWindow);
  registerMacWindowDragRegionReinstall(process.platform, mainWindow, error => {
    logDiagnostic("mac-window-drag-region-failed", error);
  });
  mainWindow.webContents.on("did-start-loading", () => {
    logDiagnostic("did-start-loading");
  });
  mainWindow.webContents.on("did-start-navigation", (_event, url, isInPlace, isMainFrame) => {
    if (!desktopNotificationDocumentNavigationInvalidatesConsumer(isInPlace, isMainFrame)) return;
    resetRendererRuntimePageState();
    if (runtimeRefreshActive && !runtimeRefreshOwnNavigation) {
      unexpectedNavigationDuringRefresh = true;
    }
    mainRendererGone = false;
    if (mainRendererRecoveryTimer !== null) {
      clearTimeout(mainRendererRecoveryTimer);
      mainRendererRecoveryTimer = null;
      mainRendererRecoveryTimerGeneration = null;
    }
    handleMainFrameDocumentNavigation(url);
    logDiagnostic("did-start-main-frame-navigation", { url: redactDiagnosticUrl(url) });
    nativeBadges.releaseDirectory();
    desktopNotifications.markHarnessLoading();
  });
  mainWindow.webContents.on("did-finish-load", () => {
    mainRendererGone = false;
    const loadedUrl = redactDiagnosticUrl(mainWindow?.webContents.getURL());
    logDiagnostic("did-finish-load", { url: loadedUrl });
    if (uprightShellMode) logUprightTiming("did-finish-load", { url: loadedUrl });
    if (runtimeRefreshActive && !runtimeRefreshOwnNavigation && mainWindow !== null && !mainWindow.isDestroyed()) {
      safeSendToWindow(mainWindow, RUNTIME_UPDATE_NOTICE_REFRESH_GUARD_CHANNEL, {
        requestId: `refresh-inherit-${randomUUID()}`,
        action: "acquire"
      });
    }
    void installRuntimeUpdateNoticeStyles({
      getCurrentUrl: () => statusWindow.webContents.getURL(),
      insertCSS: async css => await statusWindow.webContents.insertCSS(css, { cssOrigin: "user" })
    }, activeHarnessOrigin).then(async () => {
      await installAppUpdateNoticeStyles({
        getCurrentUrl: () => statusWindow.webContents.getURL(),
        insertCSS: async css => await statusWindow.webContents.insertCSS(css, { cssOrigin: "user" })
      }, statusPageUrl, activeHarnessOrigin);
    }).catch(error => {
      logDiagnostic("update-notice-style-failed", error);
    });
  });
  mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (isMainFrame) invalidateStandaloneShellReadiness();
    logDiagnostic("did-fail-load", {
      errorCode,
      errorDescription,
      validatedURL: redactDiagnosticUrl(validatedURL),
      isMainFrame
    });
    if (isMainFrame && errorCode !== -3 && !appExitRequested && !runtimeRefreshActive && uprightShellMode) {
      const coreOrigin = standaloneCoreSupervisor?.info?.origin;
      let matchesCore = false;
      if (coreOrigin !== undefined) {
        try { matchesCore = new URL(validatedURL).origin === coreOrigin; } catch { matchesCore = false; }
      }
      if (matchesCore) {
        const failedWindow = mainWindow;
        const failedSupervisor = standaloneCoreSupervisor;
        const failedDocGen = standaloneShellDocumentGeneration;
        enqueueAction(async () => {
          if (
            appExitRequested
            || !uprightShellMode
            || standaloneShellVerifiedUrl !== null
            || mainWindow !== failedWindow
            || standaloneCoreSupervisor !== failedSupervisor
            || standaloneShellDocumentGeneration !== failedDocGen
          ) return;
          await renderFailure(new Error(`即我界面加载失败（${errorDescription}，code=${String(errorCode)}），请点击重试。`), true);
        });
      }
    }
  });
  mainWindow.webContents.on("preload-error", (_event, preloadPath, error) => {
    invalidateStandaloneShellReadiness();
    logDiagnostic("preload-error", { preloadPath, error: error.stack ?? error.message });
  });
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    resetRendererRuntimePageState();
    if (runtimeRefreshActive && !runtimeRefreshOwnNavigation) {
      unexpectedNavigationDuringRefresh = true;
    }
    mainRendererGone = true;
    mainRendererGoneGeneration += 1;
    invalidateStandaloneShellReadiness();
    nativeBadges.releaseDirectory();
    logDiagnostic("render-process-gone", details);
    if (!appExitRequested && mainWindow !== null && !mainWindow.isDestroyed()) {
      if (runtimeRefreshActive) {
        deferredMainRendererCrashDuringRefresh = {
          details,
          goneGeneration: mainRendererGoneGeneration
        };
      } else {
        scheduleMainRendererRecovery(details);
      }
    }
  });
  mainWindow.webContents.on("console-message", (_event, level, message, line, sourceId) => {
    logDiagnostic("renderer-console", { level, message: message.slice(0, 4000), line, sourceId: sourceId.slice(0, 512) });
  });
  mainWindow.on("closed", () => {
    resetRendererRuntimePageState();
    mainRendererGone = true;
    if (mainRendererRecoveryTimer !== null) {
      clearTimeout(mainRendererRecoveryTimer);
      mainRendererRecoveryTimer = null;
    }
    invalidateStandaloneShellReadiness();
    nativeBadges.releaseDirectory();
    mainWindow = null;
    renderRuntimeProgressPage = null;
  });
  mainWindow.on("focus", () => {
    void refreshDesktopNotificationPermission("window-focus");
    checkAutomaticUpdates("window-focus");
  });
  mainWindow.once("ready-to-show", () => {
    const result = nativeBadges.replay();
    if (!result.accepted && result.outcome === "native-failed") {
      logDiagnostic("native-badge-replay-failed", { mode: nativeBadges.mode });
    }
    if (uprightShellMode && mainWindow !== null && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
      logUprightTiming("window-shown", { trigger: "ready-to-show" });
    }
  });
}

function installNavigationPolicy(window: BrowserWindow): void {
  const gameWindow = installGameWindowNative(window, () => activeHarnessOrigin);
  const attachmentPreview = installAttachmentPreviewNative(window, () => activeHarnessOrigin);
  const confirmationWindow = installDayReviewConfirmationWindow(window, () => activeHarnessOrigin, (child, expired) => {
    void showRecordingLinkError(child, expired).then(() => {
      if (child !== window && !child.isDestroyed()) child.close();
    });
  });
  const handleNavigation = (event: Electron.Event, targetUrl: string) => {
    if (runtimeRefreshActive && !runtimeRefreshOwnNavigation) {
      event.preventDefault();
      return;
    }
    const decision = decideNavigation(targetUrl, {
      statusPageUrl,
      harnessOrigin: activeHarnessOrigin
    });
    if (decision.kind === "allow") return;

    event.preventDefault();
    if (decision.kind === "action") enqueueAppAction(decision.action);
    if (decision.kind === "external") void openExternalBrowser(window, decision.url);
  };

  window.webContents.on("will-navigate", handleNavigation);
  window.webContents.on("will-redirect", handleNavigation);
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(details => {
    const game = gameWindow.handle(details);
    if (game) return game;
    const confirmation = confirmationWindow.handle(details);
    if (confirmation) return confirmation;
    const preview = attachmentPreview.handle(details);
    if (preview) return preview;
    const { url } = details;
    const decision = decideNavigation(url, {
      statusPageUrl,
      harnessOrigin: activeHarnessOrigin
    });
    if (decision.kind === "action") enqueueAppAction(decision.action);
    if (decision.kind === "external") void openExternalBrowser(window, decision.url);
    if (decision.kind === "allow" && /^https?:\/\//i.test(url)) void openExternalBrowser(window, url);
    return { action: "deny" };
  });
}

async function monitorWebBoot(window: BrowserWindow, session: HarnessAuthSession): Promise<void> {
  const supervisor = webBootSupervisor;
  const frame = window.webContents.mainFrame;
  const scope = activeAccountScope;
  if (new URL(frame.url).origin !== new URL(session.url).origin) return;
  const message: unknown = await window.webContents.executeJavaScriptInIsolatedWorld(1001, [
    {code: `(${observeWebBootFailure.toString()})()`}
  ]);
  if (typeof message !== "string" || !activationFailurePackages(message) ||
      session !== harnessAuthSession || session.signal.aborted || scope?.dshHome !== activeAccountScope?.dshHome ||
      window.isDestroyed() || frame !== window.webContents.mainFrame || supervisor !== webBootSupervisor ||
      reportedWebBootFailures.has(session)) return;
  reportedWebBootFailures.add(session);
  await startupDiagnostics.reportWebBootRecovery(message, async () =>
    supervisor ? supervisor.recoverWebBootFailure(session, message) : "not-applicable"
  );
}

async function renderState(
  state: HarnessState | RuntimeInstallProgress,
  forceShellRender = false
): Promise<void> {
  if (uprightShellMode && !forceShellRender) {
    const quarantined = desktopDshEngineState.quarantinedPackages;
    const installed = activeLaunchRuntime?.harnessInstalled !== false;
    if (state.kind === "ready") {
      lastHarnessReadyState = state;
      const dshOrigin = new URL(state.url).origin;
      const authSession = dshBackgroundAuthSession;
      if (authSession === null || authSession.signal.aborted) {
        return;
      }
      const cookieHeader = harnessCookieHeader(authSession);
      const bindResult = await updateStandaloneCoreDshTarget(
        standaloneCoreSupervisor,
        dshOrigin,
        cookieHeader,
        authSession
      );
      if (!bindResult.applied || !bindResult.ok) return;
      logDiagnostic("upright-dsh-engine-ready", { url: state.url });
      setDesktopDshEngineState({
        upright: true,
        status: "ready",
        installed: true,
        lazy: dshLazyMode,
        warmupScheduled: false,
        url: state.url,
        ...(quarantined === undefined ? {} : { quarantinedPackages: quarantined })
      });
    } else if (state.kind === "starting") {
      setDesktopDshEngineState({
        upright: true,
        status: "starting",
        installed: true,
        lazy: dshLazyMode,
        warmupScheduled: false,
        ...(quarantined === undefined ? {} : { quarantinedPackages: quarantined })
      });
    } else if (state.kind === "failed") {
      const errorText = [state.message, state.technicalDetails].filter(Boolean).join("\n");
      logDiagnostic("upright-dsh-engine-render-failed", { message: state.message, logPath: state.logPath });
      await updateStandaloneCoreDshTarget(standaloneCoreSupervisor, null);
      setDesktopDshEngineState({
        upright: true,
        status: "failed",
        installed,
        failureStage: installed ? "start" : "install",
        lazy: dshLazyMode,
        warmupScheduled: false,
        error: errorText,
        ...(quarantined === undefined ? {} : { quarantinedPackages: quarantined })
      });
    } else if (state.kind === "stopping") {
      await standaloneCoreSupervisor?.setDshEngineTarget(null);
      if (!installed) {
        setDesktopDshEngineState(buildNotInstalledDshEngineState(activeLaunchRuntime));
      } else {
        setDesktopDshEngineState({
          upright: true,
          status: "idle",
          installed: true,
          lazy: dshLazyMode,
          warmupScheduled: false,
          ...(quarantined === undefined ? {} : { quarantinedPackages: quarantined })
        });
      }
    }
    return;
  }

  if (state.kind === "starting") startupDiagnostics.starting();
  if (state.kind === "stopping") startupDiagnostics.cancel();
  if (state.kind === "failed") startupDiagnostics.fail(
    [state.message, state.technicalDetails].filter(Boolean).join("\n"), state.logPath
  );
  runtimeFailureVisible = state.kind === "failed";
  if (state.kind === "failed") state = { ...state, canResetRuntime: app.isPackaged && !masChannel && runtimeManager !== null };
  const window = mainWindow;
  if (window === null || window.isDestroyed()) return;
  // Every native page replacement must drain the still-live editor first.
  if (activeHarnessOrigin !== null) await conversationWindows.prepareToClose();

  if (state.kind === "ready") {
    lastHarnessReadyState = state;
    if (holdCandidateNavigation) {
      bufferedHarnessReadyState = state;
      return;
    }
    if (!accountScopeReady) {
      await renderAccountScopeWaiting();
      return;
    }
    activeHarnessOrigin = new URL(state.url).origin;
    logDiagnostic("render-ready", { url: state.url });
    const authenticated = harnessAuthSession;
    if (authenticated !== null && !authenticated.signal.aborted) {
      const readiness = harnessPageReadiness.arm(window.webContents.id, state.url, authenticated.signal);
      void readiness.ready.catch(() => undefined);
    }
    if (activeAccountScope === null || !await desktopSessionSelection.prepare(
      window.webContents.id, state.url, activeAccountScope
    )) return;
    const intent = deepLinks.peek();
    await window.loadURL(intent === undefined ? state.url : createDeepLinkHarnessUrl(state.url, intent));
    if (intent !== undefined) deepLinks.markDelivered(intent);
    startupDiagnostics.cancel();
    if (authenticated && !authenticated.signal.aborted) {
      void monitorWebBoot(window, authenticated).catch(error => logDiagnostic("web-boot-observer-failed", error));
    }
  } else if (state.kind === "runtime-installing" && renderRuntimeProgressPage !== null) {
    desktopSessionSelection.invalidate();
    activeHarnessOrigin = null;
    desktopNotifications.markHarnessLoading();
    const renderMode = await renderRuntimeProgressPage(state);
    logDiagnostic("render-runtime-progress", {
      mode: renderMode,
      phase: state.phase,
      harnessPercent: state.harnessPercent,
      pluginPercent: state.pluginPercent
    });
  } else {
    desktopSessionSelection.invalidate();
    activeHarnessOrigin = null;
    desktopNotifications.markHarnessLoading();
    const url = createStatusPageUrl(statusHtmlPath, state, runtimeEnvironment);
    logDiagnostic("render-status", { kind: state.kind, url, message: "message" in state ? state.message : undefined });
    await window.loadURL(url);
  }

  if (!window.isVisible()) window.show();
}

function notificationWindow(): HarnessNotificationWindow | null {
  const window = mainWindow;
  if (window === null) return null;
  return {
    isDestroyed: () => window.isDestroyed(),
    isMinimized: () => window.isMinimized(),
    restore: () => { window.restore(); },
    show: () => { window.show(); },
    focus: () => { window.focus(); },
    send: (channel, sourceRef) => { safeSendToWindow(window, channel, sourceRef); },
    sendActivation: (channel, activation) => { safeSendToWindow(window, channel, activation); },
    sendActivationV2: (channel, activation) => { safeSendToWindow(window, channel, activation); }
  };
}

function windowsBadgeDot(): NativeImage {
  if (windowsBadgeDotImage !== null) return windowsBadgeDotImage;
  windowsBadgeDotImage = createWindowsBadgeDotImage(nativeImage);
  return windowsBadgeDotImage;
}

function runtimeUpdateNoticeWindow(): RuntimeUpdateNoticeWindow | null {
  const window = mainWindow;
  if (window === null) return null;
  return {
    getCurrentUrl: () => window.webContents.getURL(),
    isDestroyed: () => window.isDestroyed(),
    isVisible: () => window.isVisible(),
    isFocused: () => window.isFocused(),
    isMinimized: () => window.isMinimized(),
    restore: () => { window.restore(); },
    show: () => { window.show(); },
    focus: () => { window.focus(); },
    send: (channel, snapshot) => { safeSendToWindow(window, channel, snapshot); }
  };
}

async function chooseWorkspace(): Promise<string | null> {
  return showDirectoryDialog("选择 Harness 项目目录");
}

async function showDirectoryDialog(title: string): Promise<string | null> {
  if (desktopDeviceLock?.protected) return null;
  const options: Electron.OpenDialogOptions = {
    title,
    buttonLabel: "使用此项目",
    properties: ["openDirectory"],
    ...(masChannel ? { securityScopedBookmarks: true } : {})
  };
  const result = mainWindow === null || !mainWindow.isVisible()
    ? await dialog.showOpenDialog(options)
    : await dialog.showOpenDialog(mainWindow, options);
  if (!result.canceled && result.filePaths[0] && result.bookmarks?.[0]) {
    await masBookmarks?.remember(result.filePaths[0], result.bookmarks[0]);
  }
  return result.canceled ? null : (result.filePaths[0] ?? null);
}

function installApplicationMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" }
      ]
    },
    {
      label: "文件",
      submenu: [
        {
          label: "选择项目…",
          accelerator: "CmdOrCtrl+O",
          click: () => enqueueAction(async () => {
            if (uprightShellMode) {
              if (controller !== null) {
                await controller.chooseAndSwitchWorkspace();
                return;
              }
              pendingWorkspaceSelectionAfterDshReady = true;
              navigateRendererToDshEngine("choose-workspace");
              if (activeLaunchRuntime?.harnessInstalled === true && desktopDshEngineState.status === "idle") {
                void ensureBackgroundDshEngineStarted();
              }
              return;
            }
            await controller?.chooseAndSwitchWorkspace();
          })
        },
        {
          label: "重新启动 Harness",
          accelerator: "CmdOrCtrl+Shift+R",
          click: () => enqueueAction(async () => {
            if (uprightShellMode) {
              if (activeLaunchRuntime?.harnessInstalled === false) {
                navigateRendererToDshEngine();
                return;
              }
              await restartBackgroundDshEngine();
              return;
            }
            await conversationWindows.prepareToClose();
  arkoQuickWindow.invalidate();
            await controller?.retry();
          })
        },
        { type: "separator" },
        { role: "close" }
      ]
    },
    ...(accountScopeChoices.length > 1 ? [{
      label: "会话空间",
      submenu: accountScopeChoices.map((choice, index) => ({
        label: `本机会话空间 ${String(index + 1)}`,
        type: "radio" as const,
        checked: choice.active,
        click: () => enqueueAction(async () => { await activateDesktopAccountContainer(choice.containerRef); })
      }))
    } satisfies MenuItemConstructorOptions] : []),
    {
      label: "编辑",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" }
      ]
    },
    {
      label: "窗口",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        { type: "separator" },
        { role: "front" }
      ]
    }
  ];
  installApplicationMenuForPlatform(process.platform, Menu, template);
}

async function refreshAccountScopeMenu(): Promise<void> {
  if (holdCandidateNavigation || deferredAccountScopeRelaunch || accountScopeRelaunchScheduled) return;
  accountScopeChoices = accountScopeStore === null ? [] : await accountScopeStore.accountContainers();
  installApplicationMenu();
}

async function activateDesktopAccountContainer(containerRef: string): Promise<void> {
  const store = accountScopeStore;
  if (store === null) throw new Error("DSH account scope store is unavailable");
  await renderAccountScopeWaiting();
  accountScopeReady = false;
  activeAccountScope = await store.activate(containerRef);
  scheduleAccountScopeRelaunch();
}

function enqueueAppAction(action: AppAction): void {
  // Reserve before queueing so rapid clicks cannot enqueue multiple rebuilds.
  if (runtimeResetInProgress) return;
  if (action !== "reload-runtime") {
    enqueueAction(() => handleAppAction(action));
    return;
  }
  if (!runtimeFailureVisible || masChannel) return;
  runtimeResetInProgress = true;
  enqueueAction(async () => {
    try { await handleAppAction(action); }
    finally { runtimeResetInProgress = false; }
  });
}

function enqueueAction(action: () => Promise<void>): void {
  actionQueue = actionQueue.then(action, action).catch(showActionError);
}

async function handleAppAction(action: AppAction): Promise<void> {
  if (appUpdateNotices.isInstalling()) return;
  if (action === 'reload-runtime' || action === 'retry' || action === 'choose-workspace') await conversationWindows.prepareToClose();
  if (action === "reload-runtime") {
    await reloadCurrentRuntimeEnvironment();
    return;
  }
  if (action === "retry") {
    if (uprightShellMode && (standaloneCoreSupervisor === null || standaloneCoreSupervisor.info === null || runtimeFailureVisible)) {
      await cancelAndStopBackgroundDshEngine("failure");
      await bootstrap(true);
      return;
    }
    if (runtimeRecoveryRequired) {
      // A previous stop may have failed. Keep its handle until it really exits,
      // then run journal recovery instead of bypassing it through controller.retry.
      await controller?.stop("failure");
      controller = null;
      await bootstrap(true);
    }
    else if (controller === null) await bootstrap(true);
    else await controller.retry();
    return;
  }
  if (controller === null) {
    if (action === "open-logs") {
      const openError = await shell.openPath(logPath || diagnosticLogPath);
      if (openError.length > 0) shell.showItemInFolder(logPath || diagnosticLogPath);
    }
    return;
  }
  if (action === "choose-workspace") {
    await controller.chooseAndSwitchWorkspace();
    return;
  }

  const openError = await shell.openPath(logPath);
  if (openError.length > 0) shell.showItemInFolder(logPath);
}

async function reloadCurrentRuntimeEnvironment(): Promise<void> {
  await conversationWindows.prepareToClose();
  arkoQuickWindow.invalidate();
  const manager = runtimeManager;
  if (!app.isPackaged || masChannel || manager === null) {
    throw new Error("当前客户端没有可重置的运行环境");
  }
  const userDataPath = app.getPath("userData");
  const hadProvisionedHarness = activeLaunchRuntime?.harnessInstalled === true
    || await manager.hasProvisionedHarness().catch(() => false);
  await renderState({
    kind: "runtime-installing",
    phase: "download",
    harnessPercent: 0,
    pluginPercent: 0,
    scope: process.env.ARKME_UPRIGHT_SHELL === "0" || hadProvisionedHarness ? "full" : "plugin-only"
  }, true);
  try {
    await resetRuntimeAfterFailure({
      stopHarness: async () => {
        runtimeRecoveryRequired = true;
        pendingWorkspaceSelectionAfterDshReady = false;
        dshEngineGeneration += 1;
        dshWarmupScheduler.cancel();
        dshHarnessInstallAbort?.abort();
        dshHarnessInstallAbort = null;
        const pendingInstall = dshHarnessInstallPromise;
        const pendingStart = dshEngineStartPromise;
        if (standaloneCoreRecoveryTimer !== null) {
          clearTimeout(standaloneCoreRecoveryTimer);
          standaloneCoreRecoveryTimer = null;
        }
        standaloneCoreCrashRecovery.reset();
        previousHarnessExitChecked = false;
        dshProfileRecoveredScope = null;
        await standaloneCoreSupervisor?.stop();
        standaloneCoreSupervisor = null;
        standaloneCorePluginPath = null;
        clearStandaloneCoreDshTargetState();
        invalidateStandaloneShellReadiness();
        standaloneAuthAbort?.abort();
        standaloneAuthAbort = null;
        if (controller !== null) {
          await controller.stop("failure").catch(() => undefined);
        }
        if (pendingInstall !== null) {
          await pendingInstall.catch(() => undefined);
        }
        if (pendingStart !== null) {
          await pendingStart;
        }
        if (controller !== null) {
          await controller.stop("failure");
          controller = null;
        }
        dshBackgroundAuthSession = null;
        dshEngineStartPromise = null;
        await assertPreviousHarnessExited(path.join(userDataPath, "runtime-process.json"));
        lastHarnessReadyState = null;
      },
      recoverData: async () => {
        await manager.waitForIdle();
        if (runtimeDataStore === null) throw new Error("Runtime data recovery unavailable");
        await recoverRuntimeUpgrade(runtimeDataStore, {
          commitProfile: async (dshHome, releaseId) => {
            await recoverRuntimeManagedProfileTransaction(dshHome, runtimeEnvironment, {commitReleaseId: releaseId});
          },
          commitRelease: releaseId => manager.recoverCommittedCandidate(releaseId)
        });
        if (activeAccountScope !== null) {
          const paths = accountScopeLaunchPaths(userDataPath, activeAccountScope);
          await recoverRuntimeManagedProfileTransaction(paths.dshHome, runtimeEnvironment);
        }
      },
      resetRuntime: () => manager.resetCurrentEnvironment(state => runtimeProgressRenderer.schedule(state)),
      launchRuntime: async initialRelease => {
        let release = initialRelease;
        if (!release.harnessInstalled) {
          if (process.env.ARKME_UPRIGHT_SHELL === "0") {
            release = await manager.ensureHarnessInstalled(
              release.releaseId,
              state => runtimeProgressRenderer.schedule(state)
            );
          } else if (!hasStandaloneCoreBundle(release.standalonePluginPath)) {
            throw new BadRuntimeReleaseBlockedError(
              release.releaseId,
              runtimeEnvironment,
              "当前核心插件缺少独立运行组件（lib/standalone-core.js 或 lib/standalone-shell.js），请重试重新加载运行环境。"
            );
          }
        }
        await runtimeProgressRenderer.flush();
        let runtime = launchRuntimeFromRelease(release);
        await configureAccountScopeForRuntime(userDataPath, runtime);
        const accountScope = activeAccountScope;
        if (accountScope === null) throw new Error("DSH account scope is unavailable");
        const paths = accountScopeLaunchPaths(userDataPath, accountScope);
        logDiagnostic("runtime-manual-reload", {environment: runtimeEnvironment, releaseId: release.releaseId});
        const canUseUpright = process.env.ARKME_UPRIGHT_SHELL !== "0"
          && hasStandaloneCoreBundle(runtime.standalonePluginPath);
        if (canUseUpright) {
          uprightShellMode = true;
          activeLaunchRuntime = runtime;
          runtimeRecoveryRequired = false;
          if (!runtime.harnessInstalled) {
            setDesktopDshEngineState(buildNotInstalledDshEngineState(runtime));
            runtime = await launchUprightPluginOnlyRuntime(runtime, paths, true);
            activeLaunchRuntime = runtime;
            if (!runtime.harnessInstalled) {
              return;
            }
          }
          if (hasStandaloneCoreBundle(runtime.standalonePluginPath)) {
            setDesktopDshEngineState({
              upright: true,
              status: "idle",
              installed: true,
              lazy: dshLazyMode,
              warmupScheduled: !dshLazyMode
            });
            runtime = await launchUprightStandaloneCoreWithLazyProbation(runtime, paths, true);
            activeLaunchRuntime = runtime;
            scheduleDeferredDshWarmup();
            return;
          }
        }
        uprightShellMode = false;
        await ensureDshProfileRecoveredForScope(paths.dshHome);
        setDesktopDshEngineState({ upright: false, status: "ready", installed: true, lazy: false, warmupScheduled: false });
        activeLaunchRuntime = await launchHarnessRuntime(runtime, paths, true);
      }
    });
  } finally {
    await runtimeProgressRenderer.flush();
  }
}

async function showActionError(error: unknown): Promise<void> {
  if (error instanceof ConversationDraftSaveError) { logDiagnostic('conversation-draft-save-failed', error); return; }
  console.error("Desktop action failed", error);
  await renderFailure(error, uprightShellMode && (standaloneCoreSupervisor === null || standaloneCoreSupervisor.info === null));
}

async function showFatalBootstrapError(error: unknown): Promise<void> {
  logDiagnostic("fatal-bootstrap-error", error);
  console.error("arkme failed to initialize", error);
  if (mainWindow === null && app.isReady()) createMainWindow();
  await renderFailure(error, true);
}

async function renderFailure(error: unknown, forceShellRender = false): Promise<void> {
  logDiagnostic("render-failure", error);
  const failureDiagnostic = harnessFailureDiagnostic(error);
  startupDiagnostics.fail((error instanceof Error ? error.stack ?? error.message : String(error))
    + (Object.keys(failureDiagnostic).length ? '\n[startup-operation] ' + JSON.stringify(failureDiagnostic) : ''), logPath);
  const message = error instanceof Error ? error.message : String(error);
  const workspacePath = controller?.getCurrentWorkspace();
  const display = error instanceof ElectronRuntimeManifestError || error instanceof BadRuntimeReleaseBlockedError
    || error instanceof RuntimeNetworkWaitingError
    ? {
      displayTitle: error.displayTitle,
      suggestion: error.suggestion,
      technicalDetails: error.technicalDetails,
      showWorkspaceAction: error.showWorkspaceAction,
      ...("showReloadRuntimeAction" in error
        ? { showReloadRuntimeAction: !masChannel && error.showReloadRuntimeAction }
        : {})
    }
    : {};
  const state: HarnessState = workspacePath === null || workspacePath === undefined
    ? { kind: "failed", message, logPath, ...display }
    : { kind: "failed", workspacePath, message, logPath, ...display };
  await renderState(state, forceShellRender);
}
